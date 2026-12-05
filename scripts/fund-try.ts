// Tops up the try-it helper's float of test USDC, and optionally its ETH for circle fees, from the deployer. Each try
// costs it the visitor's pot (two rounds' worth of the amount), needs four amounts in flight while it runs, and pays
// the hub's CIRCLE_FEE in ETH.
//
//   npm run fund-try -- 8           (USDC, default 5)
//   npm run fund-try -- 0 0.003     (no USDC, 0.003 ETH)
import { formatEther, formatUnits, parseEther, parseUnits } from "viem";
import { baseClient, erc20, links, loadDeployment, USDC, wallets } from "./lib.js";

const dep = loadDeployment();
if (!dep.tryIt) throw new Error("no try-it contract in the deployment record");
const amount = parseUnits(process.argv[2] ?? "5", 6);
const eth = parseEther(process.argv[3] ?? "0");
const d = wallets("deployer");
if (amount > 0n) {
  const hash = await d.base.writeContract({
    address: USDC, abi: erc20, functionName: "transfer", args: [dep.tryIt.address, amount],
  });
  const r = await baseClient.waitForTransactionReceipt({ hash });
  const held = (await baseClient.readContract({
    address: USDC, abi: erc20, functionName: "balanceOf", args: [dep.tryIt.address],
  })) as bigint;
  console.log(`${r.status}: sent ${formatUnits(amount, 6)} USDC, the helper now holds ${formatUnits(held, 6)}  ${links.baseTx(hash)}`);
}
if (eth > 0n) {
  const hash = await d.base.sendTransaction({ to: dep.tryIt.address, value: eth });
  const r = await baseClient.waitForTransactionReceipt({ hash });
  const held = await baseClient.getBalance({ address: dep.tryIt.address });
  console.log(`${r.status}: sent ${formatEther(eth)} ETH, the helper now holds ${formatEther(held)} ETH  ${links.baseTx(hash)}`);
}
