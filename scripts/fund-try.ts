// Tops up the try-it helper's float of test USDC from the deployer. Each try costs it the visitor's pot
// (two rounds' worth of the amount) and needs four amounts in flight while it runs.
//
//   npm run fund-try -- 8        (USDC, default 5)
import { formatUnits, parseUnits } from "viem";
import { baseClient, erc20, links, loadDeployment, USDC, wallets } from "./lib.js";

const dep = loadDeployment();
if (!dep.tryIt) throw new Error("no try-it contract in the deployment record");
const amount = parseUnits(process.argv[2] ?? "5", 6);
const d = wallets("deployer");
const hash = await d.base.writeContract({
  address: USDC, abi: erc20, functionName: "transfer", args: [dep.tryIt.address, amount],
});
const r = await baseClient.waitForTransactionReceipt({ hash });
const held = (await baseClient.readContract({
  address: USDC, abi: erc20, functionName: "balanceOf", args: [dep.tryIt.address],
})) as bigint;
console.log(`${r.status}: sent ${formatUnits(amount, 6)} USDC, the helper now holds ${formatUnits(held, 6)}  ${links.baseTx(hash)}`);
