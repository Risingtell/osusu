// Funds the deployer from Ethereum Sepolia ETH, for when a faucet pays Sepolia rather than Base Sepolia:
// part goes to Reactive's Sepolia faucet (1 ETH = 100 lREACT on Lasna), part over Base's bridge to Base Sepolia.
//
//   npm run fund-sepolia            (TO_REACT=0.037 TO_BASE=0.012 to change the split, in Sepolia ETH)
import { createPublicClient, createWalletClient, formatEther, http, parseAbi, parseEther } from "viem";
import { sepolia } from "viem/chains";
import { account, BASE_SEPOLIA_BRIDGE, baseClient, lasnaClient, REACTIVE, sleep } from "./lib.js";

const TO_REACT = parseEther(process.env.TO_REACT ?? "0.037");
const TO_BASE = parseEther(process.env.TO_BASE ?? "0.012");
const transport = http(process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com");
const l1 = createPublicClient({ chain: sepolia, transport });
const acct = account("deployer");
const wallet = createWalletClient({ account: acct, chain: sepolia, transport });
const me = acct.address;

const have = await l1.getBalance({ address: me });
console.log(`deployer ${me}: ${formatEther(have)} Sepolia ETH`);
if (have < TO_REACT + TO_BASE) throw new Error(`need ${formatEther(TO_REACT + TO_BASE)} Sepolia ETH plus a little gas`);
const [lasna0, base0] = await Promise.all([lasnaClient.getBalance({ address: me }), baseClient.getBalance({ address: me })]);

if (TO_REACT > 0n) {
  const tx = await wallet.writeContract({
    address: REACTIVE.sepoliaFaucet, abi: parseAbi(["function request(address) payable"]),
    functionName: "request", args: [me], value: TO_REACT,
  });
  const r = await l1.waitForTransactionReceipt({ hash: tx });
  console.log(`lREACT faucet: ${formatEther(TO_REACT)} ETH, ${r.status}  https://sepolia.etherscan.io/tx/${tx}`);
}
if (TO_BASE > 0n) {
  const tx = await wallet.writeContract({
    address: BASE_SEPOLIA_BRIDGE, abi: parseAbi(["function depositETH(uint32 minGasLimit, bytes extraData) payable"]),
    functionName: "depositETH", args: [200_000, "0x"], value: TO_BASE,
  });
  const r = await l1.waitForTransactionReceipt({ hash: tx });
  console.log(`bridge to Base Sepolia: ${formatEther(TO_BASE)} ETH, ${r.status}  https://sepolia.etherscan.io/tx/${tx}`);
}

console.log("waiting for both to arrive (the bridge takes a few minutes)…");
for (let i = 0; i < 90; i++) {
  const [l, b] = await Promise.all([lasnaClient.getBalance({ address: me }), baseClient.getBalance({ address: me })]);
  const lasnaIn = TO_REACT === 0n || l > lasna0;
  const baseIn = TO_BASE === 0n || b > base0;
  if (lasnaIn && baseIn) {
    console.log(`Lasna ${formatEther(l)} lREACT, Base Sepolia ${formatEther(b)} ETH`);
    process.exit(0);
  }
  await sleep(10_000);
}
console.log("not both arrived after 15 minutes; check again with cast balance");
