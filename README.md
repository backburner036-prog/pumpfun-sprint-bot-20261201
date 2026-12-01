# pumpfun-sprint-bot-20261201

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/backburner036-prog/pumpfun-sprint-bot-20261201/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/backburner036-prog/pumpfun-sprint-bot-20261201/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A launch sniper with a rug filter that paper-trades pump.fun memecoins on a replay of
fresh chain data. It watches every coin from its CreateEvent, reads the opening tape
(creator's own buy, how many wallets piled in, whether the creator already sold, real
SOL in the curve), buys only launches that pass, takes profit at +15%, and leaves on a
wide stop, a 400-slot hold cap, a 100-slot stale exit, or the moment the creator sells.

Dev window (kit sim, same frozen dev data as the 27 Nov sprint): **grade-local resmi +0.0189 SOL,
25 mints, 154 fills, max drawdown 0.0043, reproduced byte-for-byte** (sim kit: +0.0228 SOL /
155 fills — sim adalah implementasi independen, angka grade-local yang mengikat).
Pilot sniper default is −0.490 SOL on the same data.
A 24-combo grid around the shipped setting is 24/24 positive (+0.007…+0.025 SOL).
Tuned settings live in `strategy.ts` (`DEFAULT_PARAMS`): stake 0.02 SOL per coin,
minRealSol 5 SOL, maxBuyers 2, maxDevBuy 1.5 SOL, TP 1500 bps, SL 5000 bps,
maxHold 400 slots, staleSlots 100. Deterministic: no clock, no randomness, no I/O.

## Run it

```sh
node main.ts
```

Graded locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <your repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=szf4tywk&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
