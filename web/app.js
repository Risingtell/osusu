// Osusu's page: reads both chains directly in the browser. Nothing here is served from a database.
import { createPublicClient, decodeEventLog, formatUnits, http, isAddress, parseAbi, toEventSelector } from "https://esm.sh/viem@2.58.10";

const CFG = window.OSUSU ?? {};
const base = createPublicClient({ transport: http(CFG.baseRpc ?? "https://base-sepolia-rpc.publicnode.com") });
const lasna = createPublicClient({ transport: http(CFG.lasnaRpc ?? "https://lasna-rpc.rnk.dev/") });
const BASESCAN = "https://sepolia.basescan.org";
const REACTSCAN = "https://lasna.reactscan.net";
// Base Sepolia makes a block every 0.2 s, so a public RPC's 49,000-block log window is under 3 hours. The full history
// of a circle's closes comes from Blockscout's log index; the RPC adds the newest blocks Blockscout may not have yet.
const LOGS_API = CFG.logsApi ?? "https://base-sepolia.blockscout.com/api";
const RECENT_BLOCKS = 45_000n;

const hubAbi = parseAbi([
  "function circleCount() view returns (uint256)",
  "function getCircle(uint256) view returns ((address token, uint96 amount, address creator, uint32 roundSeconds, uint8 size, uint8 joined, uint8 round, uint8 paidCount, bool done, uint64 endsAt, string name))",
  "function getMembers(uint256) view returns (address[])",
  "function hasPaid(uint256, uint256, address) view returns (bool)",
  "function hasJoined(uint256, address) view returns (bool)",
  "event RoundClosed(uint256 indexed circleId, uint256 indexed round, address indexed recipient, uint256 pot, uint256 paidCount, address closer, address requester, bool byReactive)",
]);
const rcAbi = parseAbi([
  "function cronTopic() view returns (uint256)",
  "function paused() view returns (bool)",
  "function nextAskAt(uint256) view returns (uint256)",
  "function watched() view returns (uint256[])",
]);
const CLOCKS = {
  "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70": "every ~2 minutes (Cron100)",
  "0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4": "every ~17 minutes (Cron1000)",
  "0xd214e1d84db704ed42d37f538ea9bf71e44ba28bc1cc088b2f5deca654677a56": "every ~3 hours (Cron10000)",
};

const $ = (id) => document.getElementById(id);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (v) => `${Number(formatUnits(v, 6)).toLocaleString("en", { maximumFractionDigits: 2 })} USDC`;
const tx = (h, chain = "base") => `<a href="${chain === "base" ? BASESCAN : REACTSCAN}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>`;
const addrLink = (a, chain = "base") => `<a href="${chain === "base" ? BASESCAN : REACTSCAN}/address/${a}" target="_blank" rel="noopener">${a}</a>`;
const json = (p) => fetch(p, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

const [dep, evidence, names, live] = await Promise.all([
  json("data/deployment.json"), json("data/evidence.json"), json("data/names.json"), json("data/live-circle.json"),
]);
if (CFG.repo) $("repoLink").href = CFG.repo;
const label = new Map(Object.entries(names ?? {}).map(([a, n]) => [a.toLowerCase(), n]));
let you = null;
const nameOf = (a, i) => (you && a.toLowerCase() === you ? "You" : label.get(a.toLowerCase()) ?? `Member ${i + 1}`);

if (!dep) {
  $("circleName").textContent = "Not deployed yet";
} else {
  $("contractList").innerHTML = [
    `OsusuHub (Base Sepolia) ${addrLink(dep.hub.address)}`,
    `OsusuReactive (Reactive Lasna) ${addrLink(dep.reactive.address, "lasna")}`,
    `Callback proxy (Reactive's) ${addrLink(dep.callbackProxy)}`,
    ...(dep.tryIt ? [`OsusuTry, the try-it helper (Base Sepolia) ${addrLink(dep.tryIt.address)}`] : []),
    `USDC (Circle's test USDC) ${addrLink(dep.usdc)}`,
  ].map((l) => `<li>${l}</li>`).join("");
}

// ------------------------------------------------------------ the live circle
let circleId = Number(new URLSearchParams(location.search).get("circle")) || live?.circleId || evidence?.circleId || 0;
let circle = null;
let closesKey = null; // null until the list for this circle has been drawn

async function load() {
  if (!dep) return;
  const hub = dep.hub.address;
  if (!circleId) circleId = Number(await base.readContract({ address: hub, abi: hubAbi, functionName: "circleCount" }));
  if (!circleId) { $("circleName").textContent = "No circle yet"; return; }
  $("pickInput").value = circleId;
  const [c, members] = await Promise.all([
    base.readContract({ address: hub, abi: hubAbi, functionName: "getCircle", args: [BigInt(circleId)] }),
    base.readContract({ address: hub, abi: hubAbi, functionName: "getMembers", args: [BigInt(circleId)] }),
  ]);
  if (c.size === 0) {
    circle = null;
    $("circleName").textContent = `No circle ${circleId}`;
    for (const id of ["sRound", "sPot", "sClock", "sTaker"]) $(id).textContent = "-";
    $("members").innerHTML = "";
    $("closes").innerHTML = `<li class="muted">There is no circle ${circleId} yet.</li>`;
    closesKey = null;
    return;
  }
  const r = c.round;
  const flags = await Promise.all(members.map((m) =>
    r > 0 && !c.done
      ? base.readContract({ address: hub, abi: hubAbi, functionName: "hasPaid", args: [BigInt(circleId), BigInt(r), m] })
      : base.readContract({ address: hub, abi: hubAbi, functionName: "hasJoined", args: [BigInt(circleId), m] })));
  circle = { ...c, members, flags };
  render();
  loadAutomation().catch(() => {});
  loadCloses(members).catch(() => {});
}

function render() {
  const c = circle;
  $("circleName").textContent = c.name;
  const r = c.round;
  $("sRound").textContent = c.done ? "Done" : r === 0 ? `Joining ${c.joined}/${c.size}` : `${r} of ${c.size}`;
  $("sPot").textContent = c.done ? "Paid out" : r === 0 ? "-" : usd(c.amount * BigInt(c.paidCount));
  $("sTaker").textContent = c.done || r === 0 ? "-" : nameOf(c.members[r - 1], r - 1);
  $("members").innerHTML = c.members.map((m, i) => {
    let state, cls;
    if (c.done || i < r - 1) { state = "Took the pot"; cls = "st--took"; }
    else if (r === 0) { state = c.flags[i] ? "Joined" : "Not joined"; cls = c.flags[i] ? "st--paid" : "st--wait"; }
    else if (c.flags[i]) { state = "Paid this round"; cls = "st--paid"; }
    else { state = Date.now() / 1000 > Number(c.endsAt) ? "Late: deposit covers" : "Not paid yet"; cls = Date.now() / 1000 > Number(c.endsAt) ? "st--late" : "st--wait"; }
    if (!c.done && r > 0 && i === r - 1 && c.flags[i]) state = "Paid · takes this pot";
    return `<div class="member${!c.done && i === r - 1 ? " member--turn" : ""}">
      <div class="member__order">Takes round ${i + 1}</div>
      <div class="member__name">${esc(nameOf(m, i))}</div>
      <div class="member__addr mono"><a href="${BASESCAN}/address/${m}" target="_blank" rel="noopener">${short(m)}</a></div>
      <span class="member__state ${cls}">${state}</span>
    </div>`;
  }).join("");
  tick();
}

function tick() {
  if (!circle) return;
  const c = circle;
  if (c.done || c.round === 0) { $("sClock").textContent = "-"; return; }
  if (c.paidCount === c.size) { $("sClock").textContent = "now: all paid"; return; }
  const left = Number(c.endsAt) - Math.floor(Date.now() / 1000);
  if (left <= 0) { $("sClock").textContent = "due: on the next tick"; return; }
  const d = Math.floor(left / 86400), h = Math.floor((left % 86400) / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
  $("sClock").textContent = d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m ${s}s` : `${m}m ${String(s).padStart(2, "0")}s`;
}

async function loadAutomation() {
  const rc = dep.reactive.address;
  const [paused, topic, next] = await Promise.all([
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "paused" }),
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "cronTopic" }),
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "nextAskAt", args: [BigInt(circleId)] }),
  ]);
  $("aState").innerHTML = paused ? `<span class="dot dot--off"></span>Switched off: anyone can close a ready round` : `<span class="dot"></span>Watching the hub`;
  const hex = `0x${topic.toString(16).padStart(64, "0")}`;
  $("aClock").textContent = topic === 0n ? "Off: no round is waiting on a deadline" : CLOCKS[hex] ?? hex;
  const c = circle;
  $("aNext").textContent = c && (c.done || c.round === 0) ? "-"
    : next === 0n ? (c && c.paidCount === c.size ? "already asked" : "on the last payment")
    : new Date(Number(next) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

const pad32 = (n) => `0x${n.toString(16).padStart(64, "0")}`;
async function indexedCloses(id) {
  const q = new URLSearchParams({
    module: "logs", action: "getLogs", fromBlock: "0", toBlock: "latest", address: dep.hub.address,
    topic0: toEventSelector(hubAbi[5]), topic1: pad32(id), topic0_1_opr: "and",
  });
  const res = await fetch(`${LOGS_API}?${q}`);
  const body = res.ok ? await res.json() : null;
  if (!body || !Array.isArray(body.result)) throw new Error("log index unavailable");
  return body.result.map((l) => ({ ...decodeEventLog({ abi: hubAbi, data: l.data, topics: l.topics }), transactionHash: l.transactionHash }));
}

// The index is asked again only when the circle's round moves on; the RPC covers anything newer in between.
let indexedCache = { key: "", logs: null };
async function indexedClosesCached(id) {
  const key = `${id}:${circle?.round}:${circle?.done}`;
  if (indexedCache.key === key && indexedCache.logs) return indexedCache.logs;
  const logs = await indexedCloses(id);
  indexedCache = { key, logs };
  return logs;
}

async function loadCloses(members) {
  const id = BigInt(circleId);
  const shownFor = circleId;
  const latest = await base.getBlockNumber();
  const [indexed, recent] = await Promise.allSettled([
    indexedClosesCached(id),
    base.getLogs({ address: dep.hub.address, event: hubAbi[5], args: { circleId: id }, fromBlock: latest > RECENT_BLOCKS ? latest - RECENT_BLOCKS : 0n, toBlock: latest }),
  ]);
  if (shownFor !== circleId) return; // the visitor picked another circle meanwhile
  const logs = [...(indexed.value ?? []), ...(recent.value ?? [])];
  const rows = [];
  for (const l of logs) {
    const r = Number(l.args.round);
    if (!rows.some((x) => x.round === r)) rows.push({ round: r, to: l.args.recipient, pot: l.args.pot, auto: l.args.byReactive, hash: l.transactionHash });
  }
  const fromEvidence = (evidence?.loops ?? []).filter((l) => l.circleId === circleId);
  for (const l of fromEvidence) if (!rows.some((x) => x.round === l.round)) rows.push({ round: l.round, to: l.payout.to, pot: BigInt(Math.round(Number(l.payout.amount) * 1e6)), auto: l.callback.byReactive, hash: l.callback.tx });
  rows.sort((a, b) => b.round - a.round);
  // Without the index, an empty list could be wrong: say so instead of "none".
  const partial = indexed.status === "rejected";
  const key = rows.map((x) => x.hash).join() + (partial ? "|partial" : "");
  if (key === closesKey) return;
  closesKey = key;
  $("closes").innerHTML = rows.length ? rows.map((x) => {
    const i = members.findIndex((m) => m.toLowerCase() === x.to.toLowerCase());
    return `<li><span class="mono">Round ${x.round}</span><span>${usd(x.pot)} to ${esc(nameOf(x.to, i))} · ${tx(x.hash)}</span><span class="tag ${x.auto ? "tag--auto" : "tag--hand"}">${x.auto ? "Closed by Reactive" : "Closed by hand"}</span></li>`;
  }).join("") : partial ? `<li class="muted">Could not read this circle's history just now. Trying again…</li>` : `<li class="muted">No round closed yet.</li>`;
}

$("pickForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const n = Number($("pickInput").value);
  if (n > 0) { circleId = n; closesKey = null; history.replaceState(null, "", `?circle=${n}#live`); load(); }
});

// ------------------------------------------------------------ evidence table
if (evidence?.loops?.length) {
  $("evTable").innerHTML = `<thead><tr><th>#</th><th>What happens</th><th>Origin, Base Sepolia</th><th>react(), Lasna</th><th>Close, Base Sepolia</th><th>Money moved</th><th>Trigger to close</th></tr></thead><tbody>${
    evidence.loops.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.name)}</td><td>${esc(l.trigger.what)}${l.trigger.tx && l.trigger.tx !== "0x" ? `<br>${tx(l.trigger.tx)}` : ""}</td><td>${l.react ? `${tx(l.react.tx, "lasna")}<br><span class="small muted">${esc(l.react.reason)}</span>` : "none: automation off"}</td><td>${tx(l.callback.tx)}</td><td>${esc(l.payout.amount)} USDC to ${esc(l.payout.name)}${l.covered ? `<br><span class="small muted">${esc(l.covered.member)}'s deposit covered ${esc(l.covered.amount)}</span>` : ""}</td><td class="mono">${l.secondsFromTriggerToClose} s</td></tr>`).join("")
  }</tbody>`;
} else {
  $("evTable").innerHTML = `<tbody><tr><td class="muted">The evidence run has not happened yet.</td></tr></tbody>`;
}

// ------------------------------------------------------------ try it
const log = (html, cls = "") => { const li = document.createElement("li"); li.className = cls; li.innerHTML = html; $("tryLog").append(li); return li; };
$("tryForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const a = $("tryInput").value.trim();
  $("tryLog").innerHTML = "";
  if (!isAddress(a)) { log("That is not a valid address.", "err"); return; }
  $("tryBtn").disabled = true;
  const wait = log("Starting a two-person circle with you first in line…");
  try {
    const res = await fetch(`${CFG.tryApi ?? "/api"}/try`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: a }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `the service answered ${res.status}`);
    wait.className = "done";
    wait.innerHTML = `Circle ${body.circleId} started in one transaction: your deposit and round 1 payment were paid for you, and the other member paid last. ${tx(body.tx)}`;
    you = a.toLowerCase();
    circleId = body.circleId; closesKey = null;
    history.replaceState(null, "", `?circle=${circleId}#try`);
    watchTry(BigInt(body.circleId), BigInt(body.fromBlock ?? 0), a);
  } catch (err) {
    wait.className = "err";
    wait.textContent = `Could not start: ${err.message}`;
    $("tryBtn").disabled = false;
  }
});

async function watchTry(id, fromBlock, who) {
  const asked = log("Waiting for Reactive Network to see the last payment and close round 1…");
  const seen = new Set();
  let cursor = fromBlock || (await base.getBlockNumber()) - 50n;
  for (let i = 0; i < 400 && seen.size < 2; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const latest = await base.getBlockNumber();
      const logs = await base.getLogs({ address: dep.hub.address, event: hubAbi[5], args: { circleId: id }, fromBlock: cursor, toBlock: latest });
      for (const l of logs) {
        const r = Number(l.args.round);
        if (seen.has(r)) continue;
        seen.add(r);
        const mine = l.args.recipient.toLowerCase() === who.toLowerCase();
        if (r === 1) {
          asked.className = "done";
          asked.innerHTML = `Round 1 closed ${l.args.byReactive ? "by Reactive Network" : "by hand"}: ${usd(l.args.pot)} ${mine ? "sent to your wallet" : "paid out"} in ${tx(l.transactionHash)}`;
          log("Round 2 now waits for its deadline. Nobody will pay or press anything; Reactive's clock will close it…");
        } else {
          log(`Round 2 closed by ${l.args.byReactive ? "Reactive's clock" : "hand"} after its deadline: ${tx(l.transactionHash)}. The circle is complete.`, "done");
        }
      }
      cursor = latest + 1n;
      load();
    } catch { /* try again on the next pass */ }
  }
  $("tryBtn").disabled = false;
}

// ------------------------------------------------------------ refresh
await load();
setInterval(tick, 1000);
setInterval(() => load().catch(() => {}), 6000);
