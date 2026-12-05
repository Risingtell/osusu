// Runs a whole four-member circle on the live contracts and records the evidence as it goes.
//
//   Round 1  everyone pays           -> Reactive closes the round the moment the last payment lands
//   Round 2  chidi does not pay      -> at the deadline Reactive's clock closes it; chidi's deposit covers him
//   Round 3  the automation is off   -> nothing happens by itself; a stranger closes the round
//   Round 4  back on, everyone pays  -> Reactive closes the last round and the deposits come back
//
//   npm run demo                 (ROUND_SECONDS=180 AMOUNT=1 to change the circle)
import fs from "node:fs";
import path from "node:path";
import {
  decodeEventLog, formatUnits, parseEther, parseUnits, type Address, type Hex, type Log, type TransactionReceipt,
} from "viem";
import {
  artifact, baseClient, erc20, fmt, lasnaClient, links, loadDeployment, logsBetween, ROOT, saveDeployment, sleep, wallets,
  type Role,
} from "./lib.js";

const ROUND_SECONDS = BigInt(process.env.ROUND_SECONDS ?? "180");
const AMOUNT = parseUnits(process.env.AMOUNT ?? "1", 6);
const MEMBERS: Role[] = ["member-ada", "member-bayo", "member-chidi", "member-dayo"];
const NAMES = ["Ada", "Bayo", "Chidi", "Dayo"];

const dep = loadDeployment();
const hubAbi = artifact("OsusuHub").abi;
const rcAbi = artifact("OsusuReactive").abi;
const hub = dep.hub.address;
const rc = dep.reactive.address;
const deployer = wallets("deployer");
const stranger = wallets("stranger");
const member = MEMBERS.map((r) => wallets(r));
const addr = member.map((m) => m.acct.address);

type Loop = {
  name: string;
  circleId: number;
  round: number;
  trigger: { chain: "base-sepolia"; tx: Hex; what: string; at: number };
  react?: { chain: "lasna"; tx: Hex; reason: string; at: number };
  callback: { chain: "base-sepolia"; tx: Hex; at: number; closer: Address; byReactive: boolean };
  payout: { to: Address; name: string; amount: string; logIndex: number };
  covered?: { member: string; amount: string };
  refunds?: { to: Address; name: string; amount: string }[];
  secondsFromTriggerToClose: number;
};
const evidence: { hub: Address; reactive: Address; circleId?: number; loops: Loop[]; manual: Record<string, Hex> } = {
  hub, reactive: rc, loops: [], manual: {},
};
const EVIDENCE_FILE = path.join(ROOT, "deployments", "evidence.json");
const save = () => fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2) + "\n");

const say = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

async function baseSend(
  w: (typeof member)[number], fn: string, args: unknown[], to: Address = hub, abi = hubAbi, value?: bigint,
) {
  const hash = await w.base.writeContract({ address: to, abi, functionName: fn, args, value } as never);
  const receipt = await baseClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${fn} reverted: ${links.baseTx(hash)}`);
  return receipt;
}

async function blockTime(n: bigint, client = baseClient) {
  return Number((await client.getBlock({ blockNumber: n })).timestamp);
}

function hubEvents(logs: Log[]) {
  return logs
    .filter((l) => l.address.toLowerCase() === hub.toLowerCase())
    .map((l) => { try { return { ...decodeEventLog({ abi: hubAbi, data: l.data, topics: l.topics }), log: l }; } catch { return null; } })
    .filter((x) => x !== null);
}

/** Wait for the hub to close round `round` of circle `id`, by anyone. */
async function waitForClose(id: bigint, round: bigint, fromBlock: bigint, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  while (Date.now() < until) {
    const logs = await logsBetween(baseClient, hub, fromBlock);
    const closed = hubEvents(logs).find(
      (e) => e.eventName === "RoundClosed" && (e.args as any).circleId === id && (e.args as any).round === round,
    );
    if (closed) {
      const receipt = await baseClient.getTransactionReceipt({ hash: closed.log.transactionHash! });
      return { closed, receipt };
    }
    await sleep(1500);
  }
  throw new Error(`round ${round} did not close within ${timeoutSec} s`);
}

/** The Lasna transaction in which the reactive contract asked for this round's close. */
async function findAsk(id: bigint, round: bigint, fromBlock: bigint) {
  for (let i = 0; i < 40; i++) {
    const logs = await logsBetween(lasnaClient, rc, fromBlock);
    for (const l of logs) {
      try {
        const e = decodeEventLog({ abi: rcAbi, data: l.data, topics: l.topics });
        if (e.eventName === "Asked" && (e.args as any).circleId === id && (e.args as any).round === round) {
          const reason = ["AllPaid", "TimeUp", "Retry"][Number((e.args as any).reason)];
          return { tx: l.transactionHash!, reason, at: await blockTime(l.blockNumber!, lasnaClient) };
        }
      } catch { /* another event */ }
    }
    await sleep(3000);
  }
  return undefined;
}

function payoutIn(receipt: TransactionReceipt, to: Address) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== dep.usdc.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: erc20, data: l.data, topics: l.topics });
      if (e.eventName === "Transfer" && (e.args as any).to.toLowerCase() === to.toLowerCase()) {
        return { amount: (e.args as any).value as bigint, logIndex: l.logIndex };
      }
    } catch { /* not a transfer */ }
  }
  throw new Error(`no USDC transfer to ${to} in ${receipt.transactionHash}`);
}

async function record(name: string, id: bigint, round: bigint, trigger: Loop["trigger"], lasnaFrom: bigint, baseFrom: bigint, timeout: number) {
  const { closed, receipt } = await waitForClose(id, round, baseFrom, timeout);
  const a = closed.args as any;
  const at = await blockTime(receipt.blockNumber);
  const payout = payoutIn(receipt, a.recipient);
  const covered = hubEvents(receipt.logs).find((e) => e.eventName === "Covered");
  const refunds = hubEvents(receipt.logs).filter((e) => e.eventName === "Refunded").map((e) => ({
    to: (e.args as any).member as Address,
    name: NAMES[addr.findIndex((x) => x.toLowerCase() === (e.args as any).member.toLowerCase())],
    amount: formatUnits((e.args as any).amount, 6),
  }));
  const ask = a.byReactive ? await findAsk(id, round, lasnaFrom) : undefined;
  const who = NAMES[addr.findIndex((x) => x.toLowerCase() === a.recipient.toLowerCase())];
  const loop: Loop = {
    name, circleId: Number(id), round: Number(round), trigger,
    react: ask && { chain: "lasna", ...ask },
    callback: { chain: "base-sepolia", tx: receipt.transactionHash, at, closer: a.closer, byReactive: a.byReactive },
    payout: { to: a.recipient, name: who, amount: formatUnits(payout.amount, 6), logIndex: payout.logIndex },
    covered: covered && {
      member: NAMES[addr.findIndex((x) => x.toLowerCase() === (covered.args as any).member.toLowerCase())],
      amount: formatUnits((covered.args as any).amount, 6),
    },
    refunds: refunds.length ? refunds : undefined,
    secondsFromTriggerToClose: at - trigger.at,
  };
  evidence.loops.push(loop);
  save();
  say(`round ${round} closed ${a.byReactive ? "by Reactive" : `by ${a.closer}`}: ${loop.payout.amount} USDC to ${who}, ${loop.secondsFromTriggerToClose} s after the trigger`);
  if (loop.react) say(`  react    ${links.lasnaTx(loop.react.tx)}  (${loop.react.reason})`);
  say(`  callback ${links.baseTx(loop.callback.tx)}`);
  return loop;
}

// ------------------------------------------------------------ 0. members have gas and USDC
const perMember = AMOUNT * 5n; // a deposit plus four rounds
// Base Sepolia gas is about 0.006 gwei, so 0.0003 ETH pays for hundreds of transactions.
for (const who of [...addr, stranger.acct.address]) {
  if ((await baseClient.getBalance({ address: who })) < parseEther("0.0001")) {
    const h = await deployer.base.sendTransaction({ to: who, value: parseEther("0.0003") });
    await baseClient.waitForTransactionReceipt({ hash: h });
  }
}
for (let i = 0; i < 4; i++) {
  const usdc = (await baseClient.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [addr[i]] })) as bigint;
  if (usdc < perMember) await baseSend(deployer as never, "transfer", [addr[i], perMember - usdc], dep.usdc, erc20 as never);
  const allowance = (await baseClient.readContract({ address: dep.usdc, abi: erc20, functionName: "allowance", args: [addr[i], hub] })) as bigint;
  if (allowance < perMember) await baseSend(member[i], "approve", [hub, 2n ** 256n - 1n], dep.usdc, erc20 as never);
}
say(`members funded: ${NAMES.join(", ")} each hold ${fmt(perMember, 6)} USDC or more`);

// ------------------------------------------------------------ 1. the circle
const fee = (await baseClient.readContract({ address: hub, abi: hubAbi, functionName: "CIRCLE_FEE" })) as bigint;
const created = await baseSend(
  deployer as never, "createCircle", [`Demo circle, ${ROUND_SECONDS / 60n}-minute rounds`, AMOUNT, ROUND_SECONDS, addr],
  hub, hubAbi, fee,
);
const id = (hubEvents(created.logs).find((e) => e.eventName === "CircleCreated")!.args as any).circleId as bigint;
evidence.circleId = Number(id);
evidence.manual.createCircle = created.transactionHash;
dep.circles = { ...(dep.circles ?? {}), [`demo-${new Date().toISOString().slice(0, 16)}`]: Number(id) };
saveDeployment(dep);
say(`circle ${id} created: ${links.baseTx(created.transactionHash)}`);
for (let i = 0; i < 4; i++) {
  const r = await baseSend(member[i], "join", [id]);
  if (i === 3) evidence.manual.lastJoinOpensRound1 = r.transactionHash;
}
say(`all four joined with a ${fmt(AMOUNT, 6)} USDC deposit; round 1 is open`);
await sleep(8000); // let the reactive contract see RoundOpened

// ------------------------------------------------------------ round 1: everyone pays
let lasnaFrom = await lasnaClient.getBlockNumber();
let baseFrom = await baseClient.getBlockNumber();
let last!: TransactionReceipt;
for (let i = 0; i < 4; i++) last = await baseSend(member[i], "contribute", [id, 1n]);
await record("Everyone pays: the last payment closes the round", id, 1n,
  { chain: "base-sepolia", tx: last.transactionHash, what: "Dayo's payment, the last of four", at: await blockTime(last.blockNumber) },
  lasnaFrom, baseFrom, 300);

// ------------------------------------------------------------ round 2: chidi misses, the clock closes it
lasnaFrom = await lasnaClient.getBlockNumber();
baseFrom = await baseClient.getBlockNumber();
for (const i of [0, 1, 3]) await baseSend(member[i], "contribute", [id, 2n]);
const c2 = (await baseClient.readContract({ address: hub, abi: hubAbi, functionName: "getCircle", args: [id] })) as any;
say(`round 2: Chidi does not pay. Deadline ${new Date(Number(c2.endsAt) * 1000).toISOString()}; nobody will act`);
await record("Nobody acts: the deadline passes and Reactive's clock closes the round", id, 2n,
  { chain: "base-sepolia", tx: "0x" as Hex, what: "the round's deadline (no transaction)", at: Number(c2.endsAt) },
  lasnaFrom, baseFrom, Number(ROUND_SECONDS) + 600);

// ------------------------------------------------------------ round 3: switched off, a stranger closes
const pause = await deployer.lasna.writeContract({ address: rc, abi: rcAbi, functionName: "pause", args: [] });
await lasnaClient.waitForTransactionReceipt({ hash: pause });
evidence.manual.pauseAutomation = pause;
say(`automation switched off: ${links.lasnaTx(pause)}`);
baseFrom = await baseClient.getBlockNumber();
for (let i = 0; i < 4; i++) await baseSend(member[i], "contribute", [id, 3n]);
say("round 3: everyone paid; waiting 30 s to show nothing closes it by itself");
await sleep(30_000);
const still = (await baseClient.readContract({ address: hub, abi: hubAbi, functionName: "getCircle", args: [id] })) as any;
if (Number(still.round) !== 3) throw new Error("round 3 closed while the automation was off");
const closeByStranger = await baseSend(stranger as never, "closeRound", [id, 3n]);
evidence.manual.strangerClosesRound3 = closeByStranger.transactionHash;
await record("Automation off: a stranger closes the round, nothing is stuck", id, 3n,
  { chain: "base-sepolia", tx: closeByStranger.transactionHash, what: "a wallet outside the circle calls closeRound", at: await blockTime(closeByStranger.blockNumber) },
  0n, baseFrom, 60);
const resume = await deployer.lasna.writeContract({ address: rc, abi: rcAbi, functionName: "resume", args: [] });
await lasnaClient.waitForTransactionReceipt({ hash: resume });
evidence.manual.resumeAutomation = resume;
say(`automation back on: ${links.lasnaTx(resume)}`);
await sleep(8000);

// ------------------------------------------------------------ round 4: the circle finishes itself
lasnaFrom = await lasnaClient.getBlockNumber();
baseFrom = await baseClient.getBlockNumber();
for (let i = 0; i < 4; i++) last = await baseSend(member[i], "contribute", [id, 4n]);
const final = await record("The last round: the pot and the deposits go out by themselves", id, 4n,
  { chain: "base-sepolia", tx: last.transactionHash, what: "Dayo's payment, the last of four", at: await blockTime(last.blockNumber) },
  lasnaFrom, baseFrom, 300);
const done = (await baseClient.readContract({ address: hub, abi: hubAbi, functionName: "getCircle", args: [id] })) as any;
say(`circle ${id} ${done.done ? "complete" : "NOT complete"}; deposits refunded in ${links.baseTx(final.callback.tx)}`);
save();
console.log(`\nEvidence written to ${EVIDENCE_FILE}. Next: npm run evidence && npm run verify`);
