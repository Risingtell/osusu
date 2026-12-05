# Osusu

**The savings circle that closes itself.** A rotating savings circle (osusu, ajo, esusu, adashe) on Base Sepolia whose rounds are closed by Reactive Network: the moment the last member pays, or when the round's time is up. The pot goes straight to the member whose turn it is. Nobody holds the book and nobody has to press a button.

**Live:** [osusu.afriradar.com](https://osusu.afriradar.com) · **Video (2:39):** [youtu.be/k7nwTS3BMNI](https://youtu.be/k7nwTS3BMNI) · **Proof:** [EVIDENCE.md](EVIDENCE.md) · **Judges:** [JUDGE-QUICKSTART.md](JUDGE-QUICKSTART.md)

> **A full circle ran on live testnets.** Four rounds, every hash a link: the last payment to the payout in **1 to 2 seconds**, a deadline closed with **nobody acting** 100 s after it passed, a round closed by **a stranger** while the automation was switched off, and the final round's pot and deposits paid out by themselves. `npm run verify` re-checks all of it against the two chains: **all checks pass**.
>
> **Try it with your own wallet:** paste a Base Sepolia address on the site and test USDC lands in it, paid by a circle that Reactive closes. No signature, no wallet connection.
>
> **44 tests**, and the suite catches **35 of 35** deliberate bugs planted in the contracts ([MUTATIONS.md](MUTATIONS.md); re-run it with `npm run mutate`). All three contracts are source-verified on Sourcify (exact match).

Built for the [Reactive Omni Buildathon](https://dorahacks.io/hackathon/reactive-omni-buildathon), track **Set It and Forget It**.

## The problem

Across West Africa, people have saved this way for generations: everyone pays a fixed amount each week and one member takes the whole pot, in turn. It works because of trust in the collector, who holds the money and decides when a round is done. Collectors sometimes vanish with the pot, members pay late, and a round can sit open while everyone waits for someone to act.

A smart contract can hold the money, but a contract cannot act by itself: someone still has to call "close the round" at the right moment. Osusu hands that job to Reactive Network.

## Why I would keep it running

Osusu was built in Kano, Nigeria, where market traders save in adashe circles every week. The part that goes wrong is never the arithmetic, it is the person: the collector who holds the money, the member who is always late, the round that waits because nobody closed it. Osusu removes that person and keeps the habit. Once a circle starts, nobody needs to look after it: payments close rounds, deadlines close rounds, a first missed payment is covered from the member's own deposit, and the last round refunds every deposit left. The event-driven part is the whole product: a payment on one chain moves money to someone else seconds later, and a deadline does the same with nobody watching.

## How it works

```mermaid
sequenceDiagram
    participant M as Members (Base Sepolia)
    participant H as OsusuHub (Base Sepolia)
    participant R as OsusuReactive (Reactive Lasna)
    participant P as Reactive callback proxy (Base Sepolia)
    M->>H: contribute(circle, round)
    H-->>R: Paid(circle, round, member, paidCount, size, endsAt)
    Note over R: react(): the count reached the size, so ask now
    R->>P: requestCallbackV_1_0(closeRoundIfReady(_, circle, round))
    P->>H: closeRoundIfReady(OsusuReactive, circle, round)
    Note over H: checks its own storage: everyone paid, or time is up
    H->>M: USDC pot to the member whose turn it is
    H-->>R: RoundClosed, RoundOpened (the next round)
    Note over R: no payment by the deadline? Reactive's clock asks instead
```

1. **The last member pays.** `OsusuHub` on Base Sepolia emits `Paid` with the count so far and the round's deadline.
2. **Reactive sees it and asks.** `OsusuReactive` on Lasna is subscribed to the hub's events. When the count reaches the circle's size, `react()` requests a callback at once. When a deadline passes with someone unpaid, Reactive's clock triggers the same request.
3. **A poke, not a payout.** Reactive's callback proxy calls `closeRoundIfReady(circle, round)`. It closes the round only if the hub's own storage says everyone has paid or time is up; otherwise it does nothing. A late, repeated or stale request is harmless.
4. **The pot moves.** USDC goes to the member whose turn it is in the same transaction. A first missed payment is covered from that member's deposit, the next round opens, and after the last round every remaining deposit is refunded.

**Reactive proposes, Base decides.** The hub has no owner, no withdraw and no upgrade. The automation holds no money and has no power except to ask, and if it stops, anyone can close a ready round with `closeRound`, so nothing can get stuck.

## What Reactive Network does here

| Reactive capability | Where it is used |
|---|---|
| Subscriptions to another chain's events | `setHub` subscribes OsusuReactive to the hub's `Paid`, `RoundOpened` and `RoundClosed` on Base Sepolia ([OsusuReactive.sol](src/OsusuReactive.sol)) |
| `react()` on each log | [react()](src/OsusuReactive.sol#L144) keeps a small watch list of open rounds and asks the moment a round is fully paid |
| Cross-chain callbacks | [_ask()](src/OsusuReactive.sol#L277) calls `requestCallbackV_1_0` on the system contract; the Base Sepolia proxy delivers [closeRoundIfReady](src/OsusuHub.sol#L252) |
| Cron | Deadlines are met with Reactive's clock topics: Cron10000 (about 3 hours) while a deadline is far away, Cron1000 within about 5 hours, Cron100 (about 2 minutes) in the last half hour. [_retune()](src/OsusuReactive.sol#L298) subscribes and unsubscribes at runtime, and drops the clock entirely when no round is open, because billed ticks that do nothing are waste |
| Payer and debt | The hub pays its own callbacks from ETH each circle brings (`CIRCLE_FEE`); both contracts expose `coverDebt` |
| Runtime unsubscribe | [pause()](src/OsusuReactive.sol#L117) drops every subscription, so the off switch really stops billing; `resume()` restores them |

### Built to be left alone

Set It and Forget It means nobody is watching, so the automation is bounded:

- **Retries back off and stop.** A request that does not produce a close is retried after 5, 10, 20 minutes and so on, at most 8 times, then the round is let go (anyone can still close it).
- **The watch list cannot be flooded.** At most 20 open rounds are watched; a round due sooner evicts the one due last. Circles must use the hub's one stablecoin, at least 0.1 USDC, and pay a fee, so spam costs money.
- **One tick, bounded work.** A clock tick sends at most 4 requests and stops before Reactive's gas cap.
- **A few seconds of grace** after a deadline, so the hub agrees time is up when the request lands.
- **Anyone can refill it.** Both contracts expose `coverDebt`, so anyone can send lREACT to the automation or ETH to the hub and restart it. If it ever runs dry, the loop falls back to a manual close with `closeRound`, never a stuck pot.

### What a deposit covers

Each member's deposit is one round's payment, so it covers one missed payment, and the hub never pays a pot out of another member's money: only the missing member's own deposit is used, and every `RoundClosed` event records the pot actually paid. If a member keeps missing payments after their deposit is used up, the later pots are one payment short, and the event shows it. A circle with real money would size each deposit to the rounds left after that member's turn, or back it with a reputation or legal layer. This build is the mechanism those rules sit on.

## Judging criteria, mapped

| Criterion | Claim | Proof |
|---|---|---|
| Execution | The full loop runs on live testnets: origin event on Base Sepolia, `react()` on Lasna, callback on Base Sepolia | Round 1: [last payment](https://sepolia.basescan.org/tx/0xd77757c4ec376bcaa66fd8983999b14933dec054108d8bd5aec9fcf3ff59055e) → [react](https://lasna.reactscan.net/tx/0x556438c9f145bd18a82e1b9c22a8fedd97e61c40de4d764ef70b2498c11bb265) → [close and payout](https://sepolia.basescan.org/tx/0xb35fd4b1ba7d59da4ca969b916d7e01fa8f18968104beca06529ec30a8412d9a), 1 s |
| Execution | A deadline closes a round with nobody acting | Round 2: [react on the clock](https://lasna.reactscan.net/tx/0xb1f682f7adcdf73e182ecd9571fc0e9efaf0614511469ddd1870ebe460db5e03) → [close, missed payment covered](https://sepolia.basescan.org/tx/0xfaba9653accf214a08113ab13846b363474b06e6e786a3c188ce98f4e4b2b45f) |
| Integration | Reactive does real work: event subscriptions, callbacks and a clock it tunes itself | [OsusuReactive.sol](src/OsusuReactive.sol); a live weekly circle is watched on the 3-hour clock and its round 2 closes itself after 11 Dec 15:06 UTC ([circle 2](https://osusu.afriradar.com/?circle=2)) |
| Usefulness | A real savings practice, without a collector who can vanish | The [try-it panel](https://osusu.afriradar.com/#try) pays test USDC into a judge's own wallet |
| Craft | The automation cannot touch the money; tested and verified | 44 tests and 35 of 35 planted bugs caught ([MUTATIONS.md](MUTATIONS.md)); no owner on the hub; a stranger closed a round while the automation was off: [switched off](https://lasna.reactscan.net/tx/0x4ed88e7193905d149a86cb8f03502a6133dd81a75349540061a20a3f0db72a8a), [stranger closes](https://sepolia.basescan.org/tx/0x51a1def837e5cba5896dd3fc73f526c726514a10241576039fb12318c5288b33) |

## Contracts

| Contract | Chain | Address | Source |
|---|---|---|---|
| OsusuReactive | Reactive Lasna (5318007) | [0x6da2939ce9ce0c147f98d402159cc7c002b60f42](https://lasna.reactscan.net/address/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) | [Sourcify](https://repo.sourcify.dev/5318007/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) |
| OsusuHub | Base Sepolia (84532) | [0x6da2939ce9ce0c147f98d402159cc7c002b60f42](https://sepolia.basescan.org/address/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) | [Sourcify](https://repo.sourcify.dev/84532/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) |
| OsusuTry (try-it helper) | Base Sepolia | [0xa591311f9371a482b58f90b21e7fcd0a3efe62b6](https://sepolia.basescan.org/address/0xa591311f9371a482b58f90b21e7fcd0a3efe62b6) | [Sourcify](https://repo.sourcify.dev/84532/0xa591311f9371a482b58f90b21e7fcd0a3efe62b6) |

The hub and the reactive contract share an address because each was the deployer's first transaction on its chain. Reactive's callback proxy on Base Sepolia is `0x476F44b11F5C942c58f4c8E3d0300E5710743585`; the stablecoin is Circle's test USDC, `0x036CbD53842c5426634e7929541eC2318f3dCF7e`.

**Measured costs:** a `react()` on Lasna costs about 0.0103 lREACT (about 103k gas); a close on Base Sepolia uses about 135k gas, which at Base Sepolia's gas price is about 0.0000012 ETH from the hub's reserve.

## Run it yourself

Needs Node 20+ and [Foundry](https://getfoundry.sh).

```bash
git clone --recursive https://github.com/Risingtell/osusu && cd osusu
npm ci
forge test            # 44 tests, including the whole loop with Reactive's proxy simulated
npm run verify        # re-checks every claim in EVIDENCE.md against Base Sepolia and Lasna
npm run mutate        # plants 35 bugs one at a time and checks the tests catch each (a few minutes)
```

To deploy your own pair (test wallets go in `keys/`, which git ignores):

| Command | What it does |
|---|---|
| `npm run fund-sepolia` | Splits Sepolia ETH between Reactive's faucet (lREACT) and the bridge to Base Sepolia |
| `npm run deploy` | OsusuReactive on Lasna, then OsusuHub on Base Sepolia naming it, then `setHub`, then funds both and deploys the try-it helper |
| `npm run verify-source` | Publishes the three contracts' source on Sourcify |
| `npm run demo` | Runs the four-round circle and writes `deployments/evidence.json` |
| `npm run evidence` | Writes EVIDENCE.md from it |
| `npm run live-circle` | Starts the weekly circle the website shows |
| `npm run web` | Copies the deployment record into the site |

The website and the try-it service are one Cloudflare Worker ([service/worker.ts](service/worker.ts), [web/](web/)). The service holds a single key: the operator of `OsusuTry`, which can only start try-it circles from that contract's own float of test USDC.

## Layout

| Path | What |
|---|---|
| [src/OsusuHub.sol](src/OsusuHub.sol) | The circles: members, deposits, payments, closing, payouts (Base Sepolia) |
| [src/OsusuReactive.sol](src/OsusuReactive.sol) | The automation: watches the hub and asks it to close rounds (Reactive Lasna) |
| [src/OsusuTry.sol](src/OsusuTry.sol) | Starts a two-person circle that pays a visitor first, for the website |
| [test/](test/) | Hub tests, reactive tests, and full-loop tests with the proxy simulated |
| [scripts/](scripts/) | Deploy, demo, evidence, the chain verifier and the mutation check |
| [service/](service/), [web/](web/) | The website and its try-it endpoint |

## Before this buildathon

I built a different savings-circle app, Ajo Circle, on Arc for an Arc microgrants round in October. Osusu shares no code with it: everything in this repository was written during the buildathon.

## License

[MIT](LICENSE)
