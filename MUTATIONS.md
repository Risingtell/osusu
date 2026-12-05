# Mutation check

**35 of 35 planted bugs caught.** Each row below plants one deliberate bug in a contract and runs the whole test suite (`forge test`). A bug counts as caught when at least one test fails.

Run on 2026-12-05 against commit `eecee42`. Re-run it yourself with `npm run mutate` (needs Foundry); it rewrites this file and restores every contract afterwards. The script is [scripts/mutate.ts](scripts/mutate.ts).

| # | Contract | Planted bug | Result |
| --- | --- | --- | --- |
| 1 | OsusuHub | a round closes early with one member unpaid | caught |
| 2 | OsusuHub | a close request ignores which round it names | caught |
| 3 | OsusuHub | any callback through the proxy is labelled as Reactive's | caught |
| 4 | OsusuHub | the deployer's ReactVM id is not recognised | caught |
| 5 | OsusuHub | the pot goes to the wrong member | caught |
| 6 | OsusuHub | deposits are not refunded after the last round | caught |
| 7 | OsusuHub | a member can pay twice in one round | caught |
| 8 | OsusuHub | a payment for a closed round still counts | caught |
| 9 | OsusuHub | a circle starts without paying its callback fee | caught |
| 10 | OsusuHub | dust circles below the minimum are allowed | caught |
| 11 | OsusuHub | a deposit paid for someone is credited to the payer | caught |
| 12 | OsusuHub | a member can leave after the circle has started | caught |
| 13 | OsusuHub | a payout that fails is lost instead of kept for the member | caught |
| 14 | OsusuHub | a poke closes a round that is not ready | caught |
| 15 | OsusuReactive | it asks to close rounds that are already closed or older | caught |
| 16 | OsusuReactive | it asks one payment too early | caught |
| 17 | OsusuReactive | a repeated event for the same round resets the watch | caught |
| 18 | OsusuReactive | the clock never drops to its slow, cheap setting | caught |
| 19 | OsusuReactive | retries do not back off | caught |
| 20 | OsusuReactive | no grace period after a deadline | caught |
| 21 | OsusuReactive | it accepts events from any contract, not only the hub | caught |
| 22 | OsusuReactive | one clock tick can send unlimited requests | caught |
| 23 | OsusuReactive | no gas guard before a request | caught |
| 24 | OsusuReactive | it never gives up on a round | caught |
| 25 | OsusuReactive | a full watch list never evicts | caught |
| 26 | OsusuReactive | a full watch list always evicts | caught |
| 27 | OsusuReactive | a close for a later round is ignored | caught |
| 28 | OsusuReactive | a closed round is not remembered | caught |
| 29 | OsusuReactive | setHub subscribes while paused | caught |
| 30 | OsusuReactive | pause keeps the hub subscriptions, so billing goes on | caught |
| 31 | OsusuReactive | the callback's first argument is not left for Reactive to fill | caught |
| 32 | OsusuReactive | it still reacts while paused | caught |
| 33 | OsusuTry | one address can try twice | caught |
| 34 | OsusuTry | anyone can drain the demo float | caught |
| 35 | OsusuTry | the helper never makes the last payment | caught |
