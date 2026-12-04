// Publishes the source of every deployed contract on Sourcify, so anyone can read exactly what runs:
// OsusuReactive on Reactive Lasna, OsusuHub and OsusuTry on Base Sepolia.
//
//   npm run verify-source        (needs forge on PATH)
import { execFileSync } from "node:child_process";
import { encodeAbiParameters, parseUnits, parseEther } from "viem";
import { loadDeployment, ROOT } from "./lib.js";

const dep = loadDeployment();
const run = (chainId: number, address: string, target: string, args: `0x${string}`) => {
  console.log(`\n> ${target} at ${address} (chain ${chainId})`);
  try {
    const out = execFileSync(
      "forge",
      ["verify-contract", "--verifier", "sourcify", "--chain-id", String(chainId), "--constructor-args", args, "--watch", address, target],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    console.log(out.trim().split("\n").slice(-3).join("\n"));
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    console.log(`${err.stdout ?? ""}${err.stderr ?? ""}`.trim().split("\n").slice(-4).join("\n"));
  }
};

run(dep.reactive.chainId, dep.reactive.address, "src/OsusuReactive.sol:OsusuReactive",
  encodeAbiParameters([{ type: "uint256" }], [BigInt(dep.hub.chainId)]));
run(dep.hub.chainId, dep.hub.address, "src/OsusuHub.sol:OsusuHub", encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
  [dep.callbackProxy, dep.reactive.address, dep.deployer, dep.usdc, parseUnits(dep.hub.minAmount, 6), parseEther(dep.hub.circleFee)],
));
if (dep.tryIt) {
  run(dep.hub.chainId, dep.tryIt.address, "src/OsusuTry.sol:OsusuTry", encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }],
    [dep.hub.address, parseUnits(dep.tryIt.amount, 6), BigInt(dep.tryIt.roundSeconds)],
  ));
}
