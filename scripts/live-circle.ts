// Starts the long-running circle the website shows: four demo wallets, weekly rounds. Everyone pays round 1, which
// Reactive closes within seconds; three of four pay round 2, which then closes by itself at its deadline a week later,
// with the missing payment covered from that member's deposit. Nobody needs to act after this script.
//
//   npm run live-circle            (AMOUNT=0.5 ROUND_DAYS=7 to change it)
import fs from "node:fs";
import path from "node:path";
import { decodeEventLog, parseUnits, type Address, type Hex } from "viem";
import { artifact, baseClient, links, loadDeployment, ROOT, sleep, wallets } from "./lib.js";

const AMOUNT = parseUnits(process.env.AMOUNT ?? "0.5", 6);
const ROUND_SECONDS = BigInt(Math.round(Number(process.env.ROUND_DAYS ?? "7") * 86400));
const dep = loadDeployment();
const hub = dep.hub.address;
const abi = artifact("OsusuHub").abi;
const roles = ["member-ada", "member-bayo", "member-chidi", "member-dayo"] as const;
const member = roles.map((r) => wallets(r));
const deployer = wallets("deployer");

async function send(w: ReturnType<typeof wallets>, fn: string, args: unknown[], value?: bigint) {
  const hash = await w.base.writeContract({ address: hub, abi, functionName: fn, args, value } as never);
  const r = await baseClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${fn} failed: ${links.baseTx(hash)}`);
  return r;
}
const read = (fn: string, args: unknown[] = []) => baseClient.readContract({ address: hub, abi, functionName: fn, args } as never);

const fee = (await read("CIRCLE_FEE")) as bigint;
const created = await send(deployer, "createCircle", ["Kano market traders, weekly", AMOUNT, ROUND_SECONDS, member.map((m) => m.acct.address)], fee);
const id = (await read("circleCount")) as bigint;
console.log(`circle ${id} created  ${links.baseTx(created.transactionHash)}`);
for (const m of member) await send(m, "join", [id]);
console.log("all four joined; round 1 is open");
const from = await baseClient.getBlockNumber();
for (const m of member) await send(m, "contribute", [id, 1n]);
console.log("all four paid round 1; waiting for Reactive to close it");

let closeTx: Hex | undefined;
for (let i = 0; i < 36 && !closeTx; i++) {
  await sleep(5000);
  const logs = await baseClient.getLogs({ address: hub, fromBlock: from, toBlock: "latest" });
  for (const l of logs) {
    try {
      const e = decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      if (e.eventName === "RoundClosed" && e.args.circleId === id && e.args.round === 1n) {
        closeTx = l.transactionHash as Hex;
        console.log(`round 1 closed, byReactive=${e.args.byReactive}  ${links.baseTx(closeTx)}`);
      }
    } catch { /* another event */ }
  }
}
if (!closeTx) throw new Error("round 1 was not closed within 3 minutes");

for (const m of member.slice(0, 3)) await send(m, "contribute", [id, 2n]);
const c = (await read("getCircle", [id])) as { endsAt: bigint };
const endsAt = new Date(Number(c.endsAt) * 1000).toISOString();
console.log(`Ada, Bayo and Chidi paid round 2; Dayo did not. It closes by itself after ${endsAt}`);

const out = path.join(ROOT, "deployments", "live-circle.json");
fs.writeFileSync(out, JSON.stringify({
  circleId: Number(id), hub: hub as Address, roundSeconds: Number(ROUND_SECONDS), amount: AMOUNT.toString(),
  created: created.transactionHash, round1Close: closeTx, round2EndsAt: endsAt,
}, null, 2) + "\n");
console.log(`saved ${out}`);
