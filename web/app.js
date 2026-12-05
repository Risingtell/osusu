// Osusu's page: reads both chains directly in the browser. Nothing here is served from a database.
import { createPublicClient, decodeEventLog, formatUnits, getAbiItem, http, isAddress, parseAbi, toEventSelector } from "https://esm.sh/viem@2.58.10";

const CFG = window.OSUSU ?? {};
const base = createPublicClient({ transport: http(CFG.baseRpc ?? "https://base-sepolia-rpc.publicnode.com", { timeout: 10_000 }) });
const lasna = createPublicClient({ transport: http(CFG.lasnaRpc ?? "https://lasna-rpc.rnk.dev/", { timeout: 10_000 }) });
const BASESCAN = "https://sepolia.basescan.org";
const REACTSCAN = "https://lasna.reactscan.net";
// Base Sepolia makes a block every 0.2 s, so most public RPCs' log windows (50,000 blocks at most) hold under 3 hours.
// A circle's full history of closes comes from a gateway that searches any block range (Tenderly's public one), or
// failing that from Blockscout's log index; the RPC above adds the newest blocks in case either is behind.
const historyRpc = createPublicClient({ transport: http(CFG.historyRpc ?? "https://base-sepolia.gateway.tenderly.co", { timeout: 8_000, retryCount: 0 }) });
const LOGS_API = CFG.logsApi ?? "https://base-sepolia.blockscout.com/api";
const RECENT_BLOCKS = 45_000n;

const hubAbi = parseAbi([
  "function circleCount() view returns (uint256)",
  "function getCircle(uint256) view returns ((address token, uint96 amount, address creator, uint32 roundSeconds, uint8 size, uint8 joined, uint8 round, uint8 paidCount, bool done, uint64 endsAt, string name))",
  "function getMembers(uint256) view returns (address[])",
  "function hasPaid(uint256, uint256, address) view returns (bool)",
  "function hasJoined(uint256, address) view returns (bool)",
  "function depositOf(uint256, address) view returns (uint256)",
  "event RoundClosed(uint256 indexed circleId, uint256 indexed round, address indexed recipient, uint256 pot, uint256 paidCount, address closer, address requester, bool byReactive)",
]);
const rcAbi = parseAbi([
  "function cronTopic() view returns (uint256)",
  "function paused() view returns (bool)",
  "function nextAskAt(uint256) view returns (uint256)",
  "function watched() view returns (uint256[])",
]);
const ROUND_CLOSED = getAbiItem({ abi: hubAbi, name: "RoundClosed" });
const CLOCKS = {
  "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70": "every ~2 minutes (Cron100)",
  "0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4": "every ~17 minutes (Cron1000)",
  "0xd214e1d84db704ed42d37f538ea9bf71e44ba28bc1cc088b2f5deca654677a56": "every ~3 hours (Cron10000)",
};

const $ = (id) => document.getElementById(id);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (v) => `${Number(formatUnits(v, 6)).toLocaleString("en", { maximumFractionDigits: 2 })} USDC`;
const isHash = (h) => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const tx = (h, chain = "base") => (isHash(h) ? `<a href="${chain === "base" ? BASESCAN : REACTSCAN}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>` : "");
const addrLink = (a, chain = "base") => `<a href="${chain === "base" ? BASESCAN : REACTSCAN}/address/${a}" target="_blank" rel="noopener">${a}</a>`;
const json = (p) => fetch(p, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

const [dep, evidence, names, live] = await Promise.all([
  json("data/deployment.json"), json("data/evidence.json"), json("data/names.json"), json("data/live-circle.json"),
]);
if (CFG.repo) $("repoLink").href = CFG.repo;
const label = new Map(Object.entries(names ?? {}).map(([a, n]) => [a.toLowerCase(), n]));
let you = null;
const nameOf = (a, i) => (you && a.toLowerCase() === you ? "You" : label.get(a.toLowerCase()) ?? (i >= 0 ? `Member ${i + 1}` : short(a)));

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
const fromUrl = Number(new URLSearchParams(location.search).get("circle"));
let circleId = (Number.isInteger(fromUrl) && fromUrl > 0 ? fromUrl : 0) || live?.circleId || evidence?.circleId || 0;
let circle = null;
let closesKey = null; // what the list last showed, so a refresh that finds nothing new does not redraw it

// Refreshes overlap: every 6 s, every 3 s while a try-it runs, and on each circle switch, and any await can outlast a
// newer refresh. Each refresh takes a number, and a part of the page is drawn only for the circle on screen and never
// by an older refresh once a newer one has drawn it.
let loadSeq = 0;
const drawn = { circle: 0, automation: 0, closes: 0 };
const mayDraw = (part, id, seq) => {
  if (id !== circleId || seq < drawn[part]) return false;
  drawn[part] = seq;
  return true;
};

// On a switch nothing of the previous circle stays on screen while the new one loads.
function switchTo(id) {
  circleId = id;
  circle = null;
  closesKey = null;
  $("circleName").textContent = `Circle ${id}`;
  for (const s of ["sRound", "sPot", "sClock", "sTaker", "aNext"]) $(s).textContent = "-";
  $("members").innerHTML = "";
  $("closes").innerHTML = `<li class="muted">Looking…</li>`;
}

async function load() {
  if (!dep) return;
  const seq = ++loadSeq;
  const hub = dep.hub.address;
  if (!circleId) circleId = Number(await base.readContract({ address: hub, abi: hubAbi, functionName: "circleCount" }));
  const id = circleId;
  if (!id) { $("circleName").textContent = "No circle yet"; return; }
  if (document.activeElement !== $("pickInput")) $("pickInput").value = id;
  const [c, members] = await Promise.all([
    base.readContract({ address: hub, abi: hubAbi, functionName: "getCircle", args: [BigInt(id)] }),
    base.readContract({ address: hub, abi: hubAbi, functionName: "getMembers", args: [BigInt(id)] }),
  ]);
  if (c.size === 0) {
    if (!mayDraw("circle", id, seq)) return;
    circle = null;
    $("circleName").textContent = `No circle ${id}`;
    for (const s of ["sRound", "sPot", "sClock", "sTaker", "aNext"]) $(s).textContent = "-";
    $("members").innerHTML = "";
    $("closes").innerHTML = `<li class="muted">There is no circle ${id} yet.</li>`;
    closesKey = null;
    return;
  }
  if (id !== circleId) return;
  const r = c.round;
  const flags = await Promise.all(members.map((m) =>
    r > 0 && !c.done
      ? base.readContract({ address: hub, abi: hubAbi, functionName: "hasPaid", args: [BigInt(id), BigInt(r), m] })
      : base.readContract({ address: hub, abi: hubAbi, functionName: "hasJoined", args: [BigInt(id), m] })));
  const deposits = r > 0 && !c.done
    ? await Promise.all(members.map((m) => base.readContract({ address: hub, abi: hubAbi, functionName: "depositOf", args: [BigInt(id), m] })))
    : members.map(() => null);
  if (!mayDraw("circle", id, seq)) return;
  circle = { ...c, id, members, flags, deposits };
  render();
  loadAutomation(id, circle, seq).catch(() => {});
  loadCloses(id, circle, seq).catch(() => {});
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
    else if (Date.now() / 1000 > Number(c.endsAt)) {
      const left = c.deposits?.[i];
      state = left == null || left >= c.amount ? "Late: deposit covers" : left > 0n ? "Late: deposit covers part" : "Late: deposit used up";
      cls = "st--late";
    } else { state = "Not paid yet"; cls = "st--wait"; }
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

async function loadAutomation(id, c, seq) {
  const rc = dep.reactive.address;
  const [paused, topic, next] = await Promise.all([
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "paused" }),
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "cronTopic" }),
    lasna.readContract({ address: rc, abi: rcAbi, functionName: "nextAskAt", args: [BigInt(id)] }),
  ]);
  if (!mayDraw("automation", id, seq)) return;
  $("aState").innerHTML = paused ? `<span class="dot dot--off"></span>Switched off: anyone can close a ready round` : `<span class="dot"></span>Watching the hub`;
  const hex = `0x${topic.toString(16).padStart(64, "0")}`;
  $("aClock").textContent = topic === 0n ? "Off: no round is waiting on a deadline" : CLOCKS[hex] ?? hex;
  $("aNext").textContent = c.done || c.round === 0 ? "-"
    : next === 0n ? (c.paidCount === c.size ? "already asked" : "on the last payment")
    : new Date(Number(next) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

// ------------------------------------------------------------ rounds closed
const HUB_FROM = BigInt(dep?.hub?.block ?? 0); // no closes exist before the hub was deployed
const pad32 = (n) => `0x${n.toString(16).padStart(64, "0")}`;
const closedRounds = (c) => (c.done ? c.size : Math.max(c.round - 1, 0)); // closes the chain says have happened
const roundsIn = (logs) => new Set((logs ?? []).map((l) => Number(l.args.round)));
const hasAll = (logs, need) => { const have = roundsIn(logs); for (let r = 1; r <= need; r++) if (!have.has(r)) return false; return true; };

// The newest blocks, from the main RPC: quick, and on their own enough for a circle that started in the last 2 hours.
async function recentCloses(id) {
  const latest = await base.getBlockNumber();
  return base.getLogs({
    address: dep.hub.address, event: ROUND_CLOSED, args: { circleId: BigInt(id) },
    fromBlock: latest > RECENT_BLOCKS ? latest - RECENT_BLOCKS : 0n, toBlock: latest,
  });
}

// Blockscout's Etherscan-style log index, the second source.
async function indexedCloses(id) {
  const q = new URLSearchParams({
    module: "logs", action: "getLogs", fromBlock: String(HUB_FROM), toBlock: "latest", address: dep.hub.address,
    topic0: toEventSelector(ROUND_CLOSED), topic1: pad32(id), topic0_1_opr: "and",
  });
  const res = await fetch(`${LOGS_API}?${q}`, { signal: AbortSignal.timeout(8_000) });
  const body = res.ok ? await res.json() : null;
  // status "0" is also how it reports an error, so an empty answer counts only when it says there are no logs.
  if (!body || !Array.isArray(body.result) || !(body.status === "1" || /no logs/i.test(body.message ?? ""))) throw new Error("log index unavailable");
  return body.result
    .map((l) => ({ ...decodeEventLog({ abi: [ROUND_CLOSED], data: l.data, topics: l.topics }), transactionHash: l.transactionHash }))
    .filter((l) => l.args.circleId === BigInt(id));
}

// Each source rests on its own after it fails: the gateway for 30 s, Blockscout's index (a few requests an hour for
// each visitor) for 2 minutes.
const restUntil = { gateway: 0, index: 0 };

// The whole history, from the hub's deployment. The index is asked only when the gateway's answer and the newest blocks
// together still miss a round, so a gateway that is a block behind costs nothing.
async function fullHistory(id, need, recentP) {
  let best = null, err = null;
  if (Date.now() >= restUntil.gateway) {
    try {
      best = await historyRpc.getLogs({ address: dep.hub.address, event: ROUND_CLOSED, args: { circleId: BigInt(id) }, fromBlock: HUB_FROM, toBlock: "latest", strict: true });
    } catch (e) { err = e; restUntil.gateway = Date.now() + 30_000; }
  }
  if (!hasAll([...(best ?? []), ...((await recentP) ?? [])], need) && Date.now() >= restUntil.index) {
    try {
      const alt = await indexedCloses(id);
      if (!best || roundsIn(alt).size > roundsIn(best).size) best = alt;
    } catch (e) { err = e; restUntil.index = Date.now() + 120_000; }
  }
  if (!best) throw err ?? new Error("both history sources are resting");
  return best;
}

// Asked once per round of each circle, one request at a time. Only an answer holding every close the chain says has
// happened is kept; after a short or failed answer that circle waits 20 s before asking again.
const histCache = new Map(); // circle id -> { key, logs } once complete, { key, pending } while asking
const retryAt = new Map();
function historyOf(id, c, recentP) {
  const key = `${c.round}:${c.done}`, need = closedRounds(c);
  const hit = histCache.get(id);
  if (hit && hit.key === key) return hit.logs ? Promise.resolve(hit.logs) : hit.pending;
  if (Date.now() < (retryAt.get(id) ?? 0)) return Promise.reject(new Error("waiting before asking again"));
  const entry = { key };
  const settle = (logs) => {
    if (histCache.get(id) !== entry) return;
    if (logs && hasAll(logs, need)) histCache.set(id, { key, logs });
    else { histCache.delete(id); retryAt.set(id, Date.now() + 20_000); }
  };
  entry.pending = fullHistory(id, need, recentP).then((logs) => { settle(logs); return logs; }, (e) => { settle(null); throw e; });
  histCache.set(id, entry);
  return entry.pending;
}

// The newest blocks are drawn as soon as they arrive, and the list is drawn again when the whole history does.
async function loadCloses(id, c, seq) {
  const recentP = recentCloses(id).catch(() => null);
  const histP = historyOf(id, c, recentP).catch(() => null);
  let recent = null, hist = null, histDone = false;
  await Promise.all([
    recentP.then((v) => { recent = v; drawCloses(id, c, seq, [hist, recent], histDone); }),
    histP.then((v) => { hist = v; histDone = true; drawCloses(id, c, seq, [hist, recent], histDone); }),
  ]);
}

function drawCloses(id, c, seq, sources, histDone) {
  if (!mayDraw("closes", id, seq)) return;
  const rows = [];
  for (const l of sources.flatMap((s) => s ?? [])) {
    const r = Number(l.args.round);
    if (!isHash(l.transactionHash) || rows.some((x) => x.round === r)) continue;
    rows.push({ round: r, to: l.args.recipient, pot: l.args.pot, auto: l.args.byReactive, hash: l.transactionHash });
  }
  for (const l of (evidence?.loops ?? []).filter((e) => e.circleId === id)) {
    if (!rows.some((x) => x.round === l.round)) rows.push({ round: l.round, to: l.payout.to, pot: BigInt(Math.round(Number(l.payout.amount) * 1e6)), auto: l.callback.byReactive, hash: l.callback.tx });
  }
  rows.sort((a, b) => b.round - a.round);
  // Rounds close in order, so the newest close seen also says how many there must be.
  const need = Math.max(closedRounds(c), ...rows.map((x) => x.round));
  const note = rows.length >= need ? "" : histDone ? "Some closed rounds could not be read just now. Trying again…" : "Reading this circle's earlier rounds…";
  const key = `${id}|${rows.map((x) => x.hash).join()}|${note}`;
  if (key === closesKey) return;
  closesKey = key;
  const items = rows.map((x) => {
    const i = c.members.findIndex((m) => m.toLowerCase() === x.to.toLowerCase());
    return `<li><span class="mono">Round ${x.round}</span><span>${usd(x.pot)} to ${esc(nameOf(x.to, i))} · ${tx(x.hash)}</span><span class="tag ${x.auto ? "tag--auto" : "tag--hand"}">${x.auto ? "Closed by Reactive" : "Closed by hand"}</span></li>`;
  });
  if (note) items.push(`<li class="muted">${note}</li>`);
  $("closes").innerHTML = items.length ? items.join("") : `<li class="muted">No round closed yet.</li>`;
}

$("pickForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const n = Number($("pickInput").value);
  if (Number.isInteger(n) && n > 0) { switchTo(n); history.replaceState(null, "", `?circle=${n}#live`); load().catch(() => {}); }
});

// ------------------------------------------------------------ evidence table
if (evidence?.loops?.length) {
  $("evTable").innerHTML = `<thead><tr><th>#</th><th>What happens</th><th>Origin, Base Sepolia</th><th>react(), Lasna</th><th>Close, Base Sepolia</th><th>Money moved</th><th>Trigger to close</th></tr></thead><tbody>${
    evidence.loops.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.name)}</td><td>${esc(l.trigger.what)}${l.trigger.tx && l.trigger.tx !== "0x" ? `<br>${tx(l.trigger.tx)}` : ""}</td><td>${l.react ? `${tx(l.react.tx, "lasna")}<br><span class="small muted">${esc(l.react.reason)}</span>` : "none: automation off"}</td><td>${tx(l.callback.tx)}</td><td>${esc(l.payout.amount)} USDC to ${esc(l.payout.name)}${l.covered ? `<br><span class="small muted">${esc(l.covered.member)}'s deposit covered ${esc(l.covered.amount)}</span>` : ""}${l.refunds?.length ? `<br><span class="small muted">deposits refunded: ${l.refunds.map((f) => `${esc(f.amount)} to ${esc(f.name)}`).join(", ")}</span>` : ""}</td><td class="mono">${l.secondsFromTriggerToClose} s</td></tr>`).join("")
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
    const started = Number(body.circleId);
    if (res.status === 409 && Number.isInteger(started) && started > 0) {
      // One try per address: show the circle it already has.
      wait.className = "";
      wait.textContent = `This address already has a try-it circle, circle ${started}. It is shown in the live circle above.`;
      you = a.toLowerCase();
      switchTo(started);
      history.replaceState(null, "", `?circle=${started}#live`);
      load().catch(() => {});
      $("tryBtn").disabled = false;
      return;
    }
    if (!res.ok) throw new Error(body.error ?? `the service answered ${res.status}`);
    wait.className = "done";
    if (!(Number.isInteger(started) && started > 0)) {
      wait.innerHTML = `Your circle started in ${tx(body.tx)}, but its number could not be read yet. Reload the page in a minute to watch it.`;
      $("tryBtn").disabled = false;
      return;
    }
    wait.innerHTML = `Circle ${started} started in one transaction: your deposit and round 1 payment were paid for you, and the other member paid last. ${tx(body.tx)}`;
    you = a.toLowerCase();
    switchTo(started);
    history.replaceState(null, "", `?circle=${started}#try`);
    load().catch(() => {});
    watchTry(BigInt(started), BigInt(body.fromBlock ?? 0), a).catch(() => { $("tryBtn").disabled = false; });
  } catch (err) {
    wait.className = "err";
    wait.textContent = `Could not start: ${err.message}`;
    $("tryBtn").disabled = false;
  }
});

// The forms do nothing until this script runs (onsubmit in the page), and the button says so by staying disabled.
$("tryBtn").disabled = false;

async function watchTry(id, fromBlock, who) {
  const asked = log("Waiting for Reactive Network to see the last payment and close round 1…");
  const seen = new Set();
  let cursor = fromBlock || (await base.getBlockNumber()) - 50n;
  for (let i = 0; i < 400 && seen.size < 2; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const latest = await base.getBlockNumber();
      const logs = await base.getLogs({ address: dep.hub.address, event: ROUND_CLOSED, args: { circleId: id }, fromBlock: cursor, toBlock: latest });
      for (const l of logs) {
        const r = Number(l.args.round);
        if (seen.has(r) || !isHash(l.transactionHash)) continue;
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
      load().catch(() => {});
    } catch { /* try again on the next pass */ }
  }
  $("tryBtn").disabled = false;
}

// ------------------------------------------------------------ refresh
// A failed first read must not stop the refresh below from starting.
await load().catch(() => {});
setInterval(tick, 1000);
setInterval(() => load().catch(() => {}), 6000);
