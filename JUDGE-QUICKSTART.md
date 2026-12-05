# Judge quickstart

Three ways to check Osusu, from one minute to ten. None needs a wallet signature. To see it first, the [2:39 demo video](https://youtu.be/k7nwTS3BMNI) shows a real try-it run and the loop on both explorers.

## 1. Get paid by a circle (about 6 minutes, in the browser)

1. Open [osusu.afriradar.com/#try](https://osusu.afriradar.com/#try).
2. Paste any Base Sepolia address you control and press **Start my circle**.
3. Watch the log:
   - **Within seconds**, a two-person circle starts with you first in line. Your deposit and payment are paid for you, and the other member pays last.
   - **Seconds later**, Reactive Network closes round 1 and **0.5 test USDC arrives in your wallet**. The log links the callback transaction; on Basescan it is a call to Reactive's callback proxy, `0x476F44b1…3585`, which calls the hub.
   - **About 5 minutes after you press Start**, round 2 closes by itself, a minute or two after its deadline. Nobody pays and nobody presses anything: Reactive's clock asks for the close, and the deposits cover the two payments.

What it proves: a payout you did not sign for, arriving in your own wallet, from a round that Reactive Network closed.

## 2. Read the evidence (2 minutes)

[EVIDENCE.md](EVIDENCE.md) has one circle of four rounds on live testnets, with every hash a link:

| Round | What it shows |
|---|---|
| 1 | The last payment on Base Sepolia, `react()` on Lasna, the close on Base Sepolia: 1 s from trigger to payout |
| 2 | Nobody acts: Reactive's clock closes the round after its deadline, and the missed payment is covered from that member's deposit |
| 3 | The automation is switched off, and a wallet outside the circle closes the round: nothing gets stuck |
| 4 | The last round: the pot and every deposit go out by themselves |

On the [live page](https://osusu.afriradar.com) you can also watch a weekly circle (circle 2). Its round 2 is three-quarters paid and **closes by itself after 11 Dec 2026, 15:06 UTC**, while Reactive's clock waits on its 3-hour setting.

## 3. Re-check it yourself (5 to 10 minutes)

Needs Node 20+; the tests also need [Foundry](https://getfoundry.sh).

```bash
git clone --recursive https://github.com/Risingtell/osusu && cd osusu
npm ci
npm run verify    # reads only Base Sepolia and Lasna; prints PASS or FAIL for every claim
forge test        # 44 tests, including the full loop with Reactive's proxy simulated
```

## Where to look in the code

| What | Where |
|---|---|
| The callback Reactive delivers: a poke that checks the hub's own storage | [OsusuHub.closeRoundIfReady](src/OsusuHub.sol#L252) |
| When a round may close: everyone paid, or time is up | [OsusuHub.isReady](src/OsusuHub.sol#L242) |
| The close: cover a missed payment from the member's own deposit, pay the pot, open the next round | [OsusuHub._close](src/OsusuHub.sol#L340) |
| What Reactive does with each hub event and clock tick | [OsusuReactive.react](src/OsusuReactive.sol#L144) |
| The cross-chain request | [OsusuReactive._ask](src/OsusuReactive.sol#L277) |
| The clock that sleeps while deadlines are far away | [OsusuReactive._retune](src/OsusuReactive.sol#L298) |
| The whole loop in one test | [test/OsusuReactive.t.sol](test/OsusuReactive.t.sol), `FullLoopTest` |

## Contracts

| Contract | Chain | Address |
|---|---|---|
| OsusuReactive | Reactive Lasna (5318007) | [0x6da2939ce9ce0c147f98d402159cc7c002b60f42](https://lasna.reactscan.net/address/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) |
| OsusuHub | Base Sepolia (84532) | [0x6da2939ce9ce0c147f98d402159cc7c002b60f42](https://sepolia.basescan.org/address/0x6da2939ce9ce0c147f98d402159cc7c002b60f42) |
| OsusuTry | Base Sepolia (84532) | [0xa591311f9371a482b58f90b21e7fcd0a3efe62b6](https://sepolia.basescan.org/address/0xa591311f9371a482b58f90b21e7fcd0a3efe62b6) |

All three are source-verified on Sourcify (exact match).
