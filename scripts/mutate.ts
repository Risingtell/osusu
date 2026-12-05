// Mutation check: plants one deliberate bug at a time in the contracts and runs the whole test suite against it.
// A planted bug is "caught" when at least one test fails. Each contract is restored after its run; if the run is
// interrupted, the script stops without writing a report, and `git checkout src` undoes anything left behind.
//
//   npm run mutate        writes MUTATIONS.md and exits 1 if any planted bug survives
//
// Needs Foundry (forge) on PATH and a clean src/ (it refuses to start otherwise). Takes a few minutes: one full
// `forge test` per planted bug.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

process.env.PATH = join(homedir(), ".foundry", "bin") + delimiter + process.env.PATH;

const HUB = "src/OsusuHub.sol";
const REACTIVE = "src/OsusuReactive.sol";
const TRY = "src/OsusuTry.sol";

type Mutation = { file: string; find: string; replace: string; breaks: string };

const MUTATIONS: Mutation[] = [
  // OsusuHub: the money and the rules
  { file: HUB, find: "return c.paidCount == c.size || block.timestamp >= c.endsAt;", replace: "return c.paidCount + 1 >= c.size || block.timestamp >= c.endsAt;", breaks: "a round closes early with one member unpaid" },
  { file: HUB, find: "if (c.round == 0 || c.done || c.round != round) return false;", replace: "if (c.round == 0 || c.done) return false;", breaks: "a close request ignores which round it names" },
  { file: HUB, find: "_close(circleId, viaProxy ? requester : address(0), viaProxy && ours);", replace: "_close(circleId, viaProxy ? requester : address(0), viaProxy);", breaks: "any callback through the proxy is labelled as Reactive's" },
  { file: HUB, find: "bool ours = requester == REACTIVE || requester == REACTIVE_DEPLOYER;", replace: "bool ours = requester == REACTIVE;", breaks: "the deployer's ReactVM id is not recognised" },
  { file: HUB, find: "address recipient = m[r - 1];", replace: "address recipient = m[r % m.length];", breaks: "the pot goes to the wrong member" },
  { file: HUB, find: "                _send(c.token, m[i], left);\n", replace: "", breaks: "deposits are not refunded after the last round" },
  { file: HUB, find: "if (hasPaid[circleId][r][member]) revert AlreadyPaid(circleId, r, member);", replace: "", breaks: "a member can pay twice in one round" },
  { file: HUB, find: "if (round != r) revert WrongRound(circleId, round, r);", replace: "", breaks: "a payment for a closed round still counts" },
  { file: HUB, find: "if (msg.value != CIRCLE_FEE) revert WrongFee(msg.value, CIRCLE_FEE);", replace: "", breaks: "a circle starts without paying its callback fee" },
  { file: HUB, find: "if (amount_ < MIN_AMOUNT || amount_ > type(uint96).max)", replace: "if (amount_ == 0 || amount_ > type(uint96).max)", breaks: "dust circles below the minimum are allowed" },
  { file: HUB, find: "depositOf[circleId][member] = c.amount;", replace: "depositOf[circleId][msg.sender] = c.amount;", breaks: "a deposit paid for someone is credited to the payer" },
  { file: HUB, find: "        if (c.round != 0) revert NotOpen(circleId);\n        if (!hasJoined", replace: "        if (!hasJoined", breaks: "a member can leave after the circle has started" },
  { file: HUB, find: "            owed[token][to] += amount;\n", replace: "", breaks: "a payout that fails is lost instead of kept for the member" },
  { file: HUB, find: "if (!isReady(circleId, round)) return false;", replace: "", breaks: "a poke closes a round that is not ready" },
  // OsusuReactive: the automation
  { file: REACTIVE, find: "if (paidCount == size && round >= w.round && !(round == w.round && w.closed)) {", replace: "if (paidCount == size) {", breaks: "it asks to close rounds that are already closed or older" },
  { file: REACTIVE, find: "if (paidCount == size && round >= w.round && !(round == w.round && w.closed)) {", replace: "if (paidCount + 1 >= size && round >= w.round && !(round == w.round && w.closed)) {", breaks: "it asks one payment too early" },
  { file: REACTIVE, find: "if (round <= w.round) return;", replace: "if (round < w.round) return;", breaks: "a repeated event for the same round resets the watch" },
  { file: REACTIVE, find: "wait > 20_000 ? CRON10000", replace: "wait > 2_000_000 ? CRON10000", breaks: "the clock never drops to its slow, cheap setting" },
  { file: REACTIVE, find: "uint256 wait = RETRY_SECONDS << (w.tries > 10 ? 10 : w.tries - 1);", replace: "uint256 wait = RETRY_SECONDS;", breaks: "retries do not back off" },
  { file: REACTIVE, find: "uint256 due = w.allPaid ? 0 : w.endsAt + GRACE_SECONDS;", replace: "uint256 due = w.allPaid ? 0 : w.endsAt;", breaks: "no grace period after a deadline" },
  { file: REACTIVE, find: "log_.chainId == HUB_CHAIN_ID && log_.contractAddress == hub && log_.opCode == 4", replace: "log_.chainId == HUB_CHAIN_ID && log_.opCode == 4", breaks: "it accepts events from any contract, not only the hub" },
  { file: REACTIVE, find: "asks < MAX_ASKS_PER_TICK && gasleft() >= MIN_GAS_TO_ASK", replace: "gasleft() >= MIN_GAS_TO_ASK", breaks: "one clock tick can send unlimited requests" },
  { file: REACTIVE, find: "asks < MAX_ASKS_PER_TICK && gasleft() >= MIN_GAS_TO_ASK", replace: "asks < MAX_ASKS_PER_TICK", breaks: "no gas guard before a request" },
  { file: REACTIVE, find: "if (w.tries >= MAX_TRIES) {", replace: "if (false) {", breaks: "it never gives up on a round" },
  { file: REACTIVE, find: "if (endsAt + GRACE_SECONDS >= latest) {", replace: "if (true) {", breaks: "a full watch list never evicts" },
  { file: REACTIVE, find: "if (endsAt + GRACE_SECONDS >= latest) {", replace: "if (false) {", breaks: "a full watch list always evicts" },
  { file: REACTIVE, find: "if (round >= w.round) {\n                    if (w.active) _unwatch(circleId);", replace: "if (round == w.round) {\n                    if (w.active) _unwatch(circleId);", breaks: "a close for a later round is ignored" },
  { file: REACTIVE, find: "                    w.closed = true;\n", replace: "", breaks: "a closed round is not remembered" },
  { file: REACTIVE, find: "if (!paused) _subscribeHub();", replace: "_subscribeHub();", breaks: "setHub subscribes while paused" },
  { file: REACTIVE, find: "        if (hub != address(0)) _unsubscribeHub();\n", replace: "", breaks: "pause keeps the hub subscriptions, so billing goes on" },
  { file: REACTIVE, find: '"closeRoundIfReady(address,uint256,uint256)", address(0), circleId, round', replace: '"closeRoundIfReady(address,uint256,uint256)", address(this), circleId, round', breaks: "the callback's first argument is not left for Reactive to fill" },
  { file: REACTIVE, find: "if (paused) return;\n        if (log_.contractAddress", replace: "if (log_.contractAddress", breaks: "it still reacts while paused" },
  // OsusuTry: the try-it helper
  { file: TRY, find: "if (circleOf[visitor] != 0) revert AlreadyTried(visitor, circleOf[visitor]);", replace: "", breaks: "one address can try twice" },
  { file: TRY, find: "    function start(address visitor) external onlyOperator returns", replace: "    function start(address visitor) external returns", breaks: "anyone can drain the demo float" },
  { file: TRY, find: "        HUB.contribute(circleId, 1); // the last payment: Reactive Network closes round 1\n", replace: "", breaks: "the helper never makes the last payment" },
];

const dirty = spawnSync("git", ["status", "--porcelain", "src"], { encoding: "utf8" });
if (dirty.status !== 0 || dirty.stdout.trim()) {
  console.error("src/ has uncommitted changes (or git is missing). Commit or stash them first, so `git checkout src` stays a safe undo.");
  process.exit(1);
}

const forgeTest = () => spawnSync("forge", ["test", "--fuzz-runs", "64"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
// forge was stopped from outside (Ctrl+C, a kill): its exit code says nothing about the tests.
const interrupted = (run: ReturnType<typeof forgeTest>) =>
  run.error !== undefined || run.signal !== null || run.status === null || run.status === 130 || run.status === 3221225786;
// A planted bug is caught only when a test actually fails. A mutant that does not compile is reported separately.
const testFailed = (out: string) => /\[FAIL|Failing tests|failed tests|Encountered \d+ failing test/.test(out);
const compileFailed = (out: string) => /Compiler run failed|Error \(\d+\)|ParserError|TypeError:/.test(out);

console.log("Baseline: the suite must pass with no bug planted...");
const base = forgeTest();
if (base.status !== 0) {
  console.error(base.stdout.slice(-2000), base.stderr.slice(-2000));
  console.error("The test suite fails without any planted bug. Fix that first.");
  process.exit(1);
}

type Result = Mutation & { result: "caught" | "SURVIVED" | "pattern not found" | "did not compile" };
const results: Result[] = [];
for (const [i, m] of MUTATIONS.entries()) {
  const original = readFileSync(m.file, "utf8");
  const hits = original.split(m.find).length - 1;
  if (hits !== 1) {
    results.push({ ...m, result: "pattern not found" });
    console.log(`${String(i + 1).padStart(2)}  pattern not found (${hits})  ${m.breaks}`);
    continue;
  }
  writeFileSync(m.file, original.replace(m.find, m.replace));
  let run: ReturnType<typeof forgeTest>;
  try {
    run = forgeTest();
  } finally {
    writeFileSync(m.file, original);
  }
  if (interrupted(run)) {
    console.error(`\nInterrupted at planted bug ${i + 1}. ${m.file} is restored; MUTATIONS.md was not changed.`);
    process.exit(130);
  }
  const out = `${run.stdout}\n${run.stderr}`;
  const result: Result["result"] =
    run.status === 0 ? "SURVIVED" : testFailed(out) ? "caught" : compileFailed(out) ? "did not compile" : "caught";
  results.push({ ...m, result });
  console.log(`${String(i + 1).padStart(2)}  ${result.padEnd(8)}  ${m.breaks}`);
}

const caught = results.filter((r) => r.result === "caught").length;
const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
const contractName = (f: string) => f.replace("src/", "").replace(".sol", "");
const md = [
  "# Mutation check",
  "",
  `**${caught} of ${results.length} planted bugs caught.** Each row below plants one deliberate bug in a contract and runs the whole test suite (\`forge test\`). A bug counts as caught when at least one test fails.`,
  "",
  `Run on ${new Date().toISOString().slice(0, 10)} against commit \`${commit}\`. Re-run it yourself with \`npm run mutate\` (needs Foundry); it rewrites this file and restores every contract afterwards. The script is [scripts/mutate.ts](scripts/mutate.ts).`,
  "",
  "| # | Contract | Planted bug | Result |",
  "| --- | --- | --- | --- |",
  ...results.map((r, i) => `| ${i + 1} | ${contractName(r.file)} | ${r.breaks} | ${r.result} |`),
  "",
].join("\n");
writeFileSync("MUTATIONS.md", md);
console.log(`\n${caught} of ${results.length} caught. Wrote MUTATIONS.md`);
process.exit(caught === results.length ? 0 : 1);
