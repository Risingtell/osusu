// Checks every claim in deployments/evidence.json against the two chains, trusting nothing else.
// Exits with 1 if any check fails.
//
//   npm run verify
import fs from "node:fs";
import path from "node:path";
import { decodeEventLog, formatUnits, parseUnits, type Hex, type Log, type PublicClient } from "viem";
import { artifact, baseClient, erc20, lasnaClient, loadDeployment, REACTIVE, ROOT } from "./lib.js";

const dep = loadDeployment();
const ev = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "evidence.json"), "utf8"));
const hubAbi = artifact("OsusuHub").abi;
const rcAbi = artifact("OsusuReactive").abi;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
}

function decoded(logs: Log[], address: string, abi: typeof hubAbi) {
  return logs.filter((l) => same(l.address, address)).flatMap((l) => {
    try { return [{ ...decodeEventLog({ abi, data: l.data, topics: l.topics }), log: l }]; } catch { return []; }
  });
}

async function receipt(client: PublicClient, hash: Hex) {
  try { return await client.getTransactionReceipt({ hash }); } catch { return undefined; }
}

// ------------------------------------------------------------ the contracts
const [hubCode, rcCode] = await Promise.all([
  baseClient.getCode({ address: dep.hub.address }),
  lasnaClient.getCode({ address: dep.reactive.address }),
]);
check(!!hubCode && hubCode.length > 2, `OsusuHub has code on Base Sepolia at ${dep.hub.address}`);
check(!!rcCode && rcCode.length > 2, `OsusuReactive has code on Lasna at ${dep.reactive.address}`);
const [hubReactive, rcHub, proxy] = await Promise.all([
  baseClient.readContract({ address: dep.hub.address, abi: hubAbi, functionName: "REACTIVE" }),
  lasnaClient.readContract({ address: dep.reactive.address, abi: rcAbi, functionName: "hub" }),
  baseClient.readContract({ address: dep.hub.address, abi: hubAbi, functionName: "_SERVICE_PROVIDER" }),
]);
check(same(hubReactive as string, dep.reactive.address), "the hub names the reactive contract");
check(same(rcHub as string, dep.hub.address), "the reactive contract watches the hub");
check(same(proxy as string, REACTIVE.baseCallbackProxy), "the hub's service provider is Reactive's Base Sepolia callback proxy");
const ownerless = await baseClient.call({ to: dep.hub.address, data: "0x8da5cb5b" }).then(() => false, () => true); // owner()
check(ownerless, "the hub has no owner() function");

// ------------------------------------------------------------ each loop
for (const loop of ev.loops) {
  console.log(`\n${loop.name} (circle ${loop.circleId}, round ${loop.round})`);
  if (loop.trigger.tx && loop.trigger.tx !== "0x") {
    const r = await receipt(baseClient, loop.trigger.tx);
    check(r?.status === "success", `trigger tx exists and succeeded on Base Sepolia: ${loop.trigger.tx}`);
  }
  if (loop.react) {
    const r = await receipt(lasnaClient, loop.react.tx);
    check(r?.status === "success", `react tx exists and succeeded on Lasna: ${loop.react.tx}`);
    const asked = r && decoded(r.logs, dep.reactive.address, rcAbi).find(
      (e) => e.eventName === "Asked" && Number((e.args as any).circleId) === loop.circleId && Number((e.args as any).round) === loop.round,
    );
    check(!!asked, `  in it, OsusuReactive asked for circle ${loop.circleId} round ${loop.round}`);
  }
  const cb = await receipt(baseClient, loop.callback.tx);
  check(cb?.status === "success", `close tx exists and succeeded on Base Sepolia: ${loop.callback.tx}`);
  if (!cb) continue;
  const closed = decoded(cb.logs, dep.hub.address, hubAbi).find(
    (e) => e.eventName === "RoundClosed" && Number((e.args as any).circleId) === loop.circleId && Number((e.args as any).round) === loop.round,
  );
  check(!!closed, `  in it, the hub closed circle ${loop.circleId} round ${loop.round}`);
  if (closed) {
    const a = closed.args as any;
    check(a.byReactive === loop.callback.byReactive, `  closed ${a.byReactive ? "by Reactive Network" : "by hand"}, as claimed`);
    if (loop.callback.byReactive) {
      check(same(cb.to ?? "", REACTIVE.baseCallbackProxy), "  delivered through Reactive's callback proxy");
      check(same(a.requester, dep.reactive.address), "  at the request of OsusuReactive");
    }
    const t = cb.logs.find((l) => l.logIndex === loop.payout.logIndex);
    const tr = t && same(t.address, dep.usdc) ? decodeEventLog({ abi: erc20, data: t.data, topics: t.topics }) : undefined;
    check(!!tr && same((tr.args as any).to, a.recipient) && same((tr.args as any).to, loop.payout.to),
      `  USDC went to the round's member (${loop.payout.name}, ${loop.payout.amount} USDC)`);
  }
  if (loop.refunds?.length) {
    const refunded = decoded(cb.logs, dep.hub.address, hubAbi).filter(
      (e) => e.eventName === "Refunded" && Number((e.args as any).circleId) === loop.circleId,
    );
    check(refunded.length === loop.refunds.length, `  ${loop.refunds.length} deposits refunded, no more and no fewer`);
    for (const f of loop.refunds) {
      const hit = refunded.find((e) => same((e.args as any).member, f.to));
      const paid = cb.logs.some((l) => {
        if (!same(l.address, dep.usdc)) return false;
        try {
          const t = decodeEventLog({ abi: erc20, data: l.data, topics: l.topics });
          const a = t.args as any;
          return t.eventName === "Transfer" && same(a.from, dep.hub.address) && same(a.to, f.to) && a.value === parseUnits(f.amount, 6);
        } catch { return false; }
      });
      check(!!hit && formatUnits((hit.args as any).amount, 6) === f.amount && paid,
        `  ${f.name}'s deposit refunded and paid in USDC in the same transaction (${f.amount} USDC)`);
    }
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
