# Frost Replay — Two Dollars, One Replay

Paper-trading bot for the make.fun pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It trades a 10 SOL paper bankroll against replayed
curve events and is scored on final net PnL over a six-hour window.

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/AryFlows/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/AryFlows/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

## How it trades

The bot keeps a per-coin tape of recent trades and reads flow statistics off
it: net SOL flow, distinct buyers, price progress inside the window, distance
from the window high, and how concentrated the buying is.

Two entry modes:

- **Early sniper** — coins 40–900 slots old with 0.8–10 SOL of real reserve.
  Needs at least 1.0 SOL of net buying from 6+ distinct buyers in 30 slots,
  still accelerating (0.25 SOL net in the last 10 slots), price up 18–150%
  and within 4% of its window high, no single buyer dominating.
  First buy 0.03 SOL.
- **Ride** — coins 900+ slots old with 30–72 SOL of real reserve. Needs
  1.8 SOL net flow from 7+ buyers in 60 slots (0.5 SOL of it in the last
  10), price up 3–70% near the high. First buy 0.15 SOL.

Winners get pyramided (+0.06 SOL at most once per 60 slots while flow stays
positive and price holds, capped at 1.0 SOL per coin, 4 SOL total exposure,
4 momentum positions). Exits: −8% stop-loss, a trailing stop armed at +15%
that exits 18% below the peak, a one-third take-profit at 2×, a flow-fade
exit, a 2,500-slot time stop, and — once a coin's real reserve passes
60 SOL — a ride mode that only bails on a catastrophe drop. An equity
kill-switch flattens everything and stops momentum entries if equity falls
22% from its peak.

A separate probe routine keeps the round-trip guardrail on pace: tiny
0.012 SOL in-and-out trades on liquid coins, at most one at a time.

Every decision is a pure function of harness state — no clock, no randomness,
no environment — so two executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: hands the strategy to `runBot`.
- `strategy.ts` — the strategy: tape, flow statistics, entries, exits, probes.
- `vendor/makefun-bot.ts` — the replay protocol shim from the competition kit.
