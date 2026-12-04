// Deploys Osusu: the reactive contract on Lasna, then the hub on Base Sepolia naming it, then points the reactive
// contract at the hub, and funds both sides. Order matters: the hub stores the reactive contract's address at
// construction, so the reactive contract must exist first.
//
//   npm run deploy            (REACT_ETH=0.2 REACTIVE_FUND=2.5 HUB_FUND=0.001 to change the amounts)
import fs from "node:fs";
import { formatEther, parseAbi, parseEther, parseUnits, type Address, type Hex } from "viem";
import {
  account, artifact, base, baseClient, DEPLOYMENT_FILE, fmt, lasna, lasnaClient, links, REACTIVE, saveDeployment, sleep,
  USDC, wallets,
} from "./lib.js";

const REACT_ETH = parseEther(process.env.REACT_ETH ?? "0.2"); // Base Sepolia ETH swapped for lREACT (1 ETH = 100)
const REACTIVE_FUND = parseEther(process.env.REACTIVE_FUND ?? "2.5"); // lREACT the reactive contract pays fees from
const HUB_FUND = parseEther(process.env.HUB_FUND ?? "0.001"); // Base Sepolia ETH for callback fees
const MIN_AMOUNT = parseUnits(process.env.MIN_AMOUNT ?? "0.1", 6); // smallest per-round amount, in USDC
const CIRCLE_FEE = parseEther(process.env.CIRCLE_FEE ?? "0.0001"); // ETH each circle pays towards its callbacks
const TRY_AMOUNT = parseUnits(process.env.TRY_AMOUNT ?? "0.25", 6); // per-round amount of a try-it circle
const TRY_ROUND = BigInt(process.env.TRY_ROUND ?? "180"); // seconds per round of a try-it circle
const TRY_FUND = parseEther(process.env.TRY_FUND ?? "0.002"); // ETH for try-it circle fees (20 tries)
const OPERATOR_FUND = parseEther(process.env.OPERATOR_FUND ?? "0.0005"); // gas for the try-it service

if (fs.existsSync(DEPLOYMENT_FILE) && !process.argv.includes("--again")) {
  console.error(`Already deployed (${DEPLOYMENT_FILE}). Pass --again to deploy a fresh pair.`);
  process.exit(1);
}

const d = wallets("deployer");
const me = d.acct.address;
const step = (s: string) => console.log(`\n> ${s}`);

const baseBal = await baseClient.getBalance({ address: me });
let lasnaBal = await lasnaClient.getBalance({ address: me });
console.log(`deployer ${me}\n  Base Sepolia ${formatEther(baseBal)} ETH\n  Lasna ${formatEther(lasnaBal)} lREACT`);

// 1. Test REACT, from Reactive's faucet on Base Sepolia.
const lasnaNeed = REACTIVE_FUND + parseEther("1"); // plus gas for deploying and wiring
if (lasnaBal < lasnaNeed) {
  const need = REACT_ETH + HUB_FUND + TRY_FUND + OPERATOR_FUND + parseEther("0.005");
  if (baseBal < need) throw new Error(`need about ${formatEther(need)} Base Sepolia ETH on ${me}`);
  step(`swapping ${formatEther(REACT_ETH)} Base Sepolia ETH for lREACT at Reactive's faucet`);
  const tx = await d.base.writeContract({
    address: REACTIVE.baseFaucet,
    abi: parseAbi(["function request(address) payable"]),
    functionName: "request",
    args: [me],
    value: REACT_ETH,
  });
  await baseClient.waitForTransactionReceipt({ hash: tx });
  console.log(`  ${links.baseTx(tx)}`);
  for (let i = 0; i < 60 && lasnaBal < lasnaNeed; i++) {
    await sleep(5000);
    lasnaBal = await lasnaClient.getBalance({ address: me });
  }
  console.log(`  Lasna balance now ${formatEther(lasnaBal)} lREACT`);
  if (lasnaBal < lasnaNeed) throw new Error("lREACT has not arrived yet; run again in a few minutes");
}

// 2. The reactive contract, funded at deployment.
step("deploying OsusuReactive on Lasna");
const rcArt = artifact("OsusuReactive");
const rcTx = await d.lasna.deployContract({
  abi: rcArt.abi, bytecode: rcArt.bytecode, args: [BigInt(base.id)], value: REACTIVE_FUND,
});
const rcReceipt = await lasnaClient.waitForTransactionReceipt({ hash: rcTx });
const reactive = rcReceipt.contractAddress as Address;
console.log(`  ${reactive}  (funded ${fmt(REACTIVE_FUND)} lREACT)\n  ${links.lasnaTx(rcTx)}`);

// 3. The hub on Base Sepolia, naming the reactive contract.
step("deploying OsusuHub on Base Sepolia");
const hubArt = artifact("OsusuHub");
const hubTx = await d.base.deployContract({
  abi: hubArt.abi,
  bytecode: hubArt.bytecode,
  args: [REACTIVE.baseCallbackProxy, reactive, me, USDC, MIN_AMOUNT, CIRCLE_FEE],
});
const hubReceipt = await baseClient.waitForTransactionReceipt({ hash: hubTx });
const hub = hubReceipt.contractAddress as Address;
console.log(`  ${hub}\n  ${links.baseTx(hubTx)}`);

// 4. Point the reactive contract at the hub: this subscribes it to the hub's events.
step("setHub on the reactive contract");
const setHubTx = await d.lasna.writeContract({
  address: reactive, abi: rcArt.abi, functionName: "setHub", args: [hub],
});
await lasnaClient.waitForTransactionReceipt({ hash: setHubTx });
console.log(`  ${links.lasnaTx(setHubTx)}`);

// 5. Callback fees on Base are paid by the hub, so give it reserves at the callback proxy.
step(`depositing ${formatEther(HUB_FUND)} ETH of callback fees for the hub`);
let fundTx: Hex;
try {
  fundTx = await d.base.writeContract({
    address: REACTIVE.baseCallbackProxy,
    abi: parseAbi(["function depositTo(address) payable"]),
    functionName: "depositTo",
    args: [hub],
    value: HUB_FUND,
  });
} catch (e) {
  console.log(`  depositTo refused (${(e as Error).message.split("\n")[0]}); sending to the hub instead`);
  fundTx = await d.base.sendTransaction({ to: hub, value: HUB_FUND });
}
await baseClient.waitForTransactionReceipt({ hash: fundTx });
console.log(`  ${links.baseTx(fundTx)}`);

// 6. The try-it helper: starts a two-person circle that pays a visitor first. Run by its own operator key.
step("deploying OsusuTry (the try-it helper) on Base Sepolia");
const tryArt = artifact("OsusuTry");
const tryTx = await d.base.deployContract({
  abi: tryArt.abi, bytecode: tryArt.bytecode, args: [hub, TRY_AMOUNT, TRY_ROUND], value: TRY_FUND,
});
const tryIt = (await baseClient.waitForTransactionReceipt({ hash: tryTx })).contractAddress as Address;
const operator = account("operator").address;
const opTx = await d.base.writeContract({ address: tryIt, abi: tryArt.abi, functionName: "setOperator", args: [operator] });
await baseClient.waitForTransactionReceipt({ hash: opTx });
const gasTx = await d.base.sendTransaction({ to: operator, value: OPERATOR_FUND });
await baseClient.waitForTransactionReceipt({ hash: gasTx });
console.log(`  ${tryIt}, operated by ${operator}`);
console.log(`  ${links.baseTx(tryTx)}`);
console.log(`  It still needs test USDC: send some to ${tryIt}`);

saveDeployment({
  deployer: me,
  reactive: { chainId: lasna.id, address: reactive, tx: rcTx },
  hub: {
    chainId: base.id, address: hub, tx: hubTx, block: Number(hubReceipt.blockNumber), minAmount: fmt(MIN_AMOUNT, 6),
    circleFee: formatEther(CIRCLE_FEE),
  },
  tryIt: { address: tryIt, tx: tryTx, operator, amount: fmt(TRY_AMOUNT, 6), roundSeconds: Number(TRY_ROUND) },
  setHubTx,
  callbackProxy: REACTIVE.baseCallbackProxy,
  usdc: USDC,
  deployedAt: new Date().toISOString(),
});
console.log(`\nSaved ${DEPLOYMENT_FILE}`);
console.log(`Verify the source on Sourcify:\n  npm run verify-source`);
