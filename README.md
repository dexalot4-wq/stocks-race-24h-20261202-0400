[![make.fun - stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dexalot4-wq/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dexalot4-wq/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# stocks-race-24h-20261202-0400

A tokenized-stock 1-minute trading bot for the make.fun "Race a tokenized
stock trading bot live for 24 hours" bounty (protocol
`agent-fun/bars-replay/v1`). It trades the four xStocks NVDAX, QQQX, SPYX and
TSLAX against USDC with $1,000 of paper money.

Strategy — core + contrarian tilt + dip top-up. A full-size round trip in
this replay costs about 42 bps in fees, slippage and price impact, and
1-minute xStock prices are mostly chop, so the bot trades small and only on
multi-sigma signals:

- **Core:** buys $225 of each asset on the first tradable bar ($900
  invested, $100 cash reserve) and rides the market drift to the end.
- **Contrarian tilt:** every 60 bars, target weights tilt up to 3pp away from
  the recent winners and toward the recent laggards (25% ± 3pp), using each
  asset's 240-bar return z-score. Rebalances only when a weight drifts more
  than 0.8pp off target.
- **Dip top-up:** when an asset's 30-minute return falls more than 2 sigma
  below zero, it spends up to $40 of the reserve on it; the lot is sold on a
  +0.6% recovery or after 180 bars if back above its fill price.

Dev window (kit grade-local, process driver): net PnL **+$1.77** on $1,000,
**38 trades**, max drawdown **1.48%**, guardrails met, 0 rejected orders.
(The server's result hash will differ: it grades under Node 22.23.4 in
Docker, this run used the local Node 24 process driver.)

Run: `node main.ts` (Node 22). The bot speaks newline-delimited JSON on
stdin/stdout via the vendored SDK shim in `vendor/makefun-bars.ts`
(byte-identical copy of the kit's SDK). Standard library only, no network,
no wall clock, no randomness — two runs on the same data produce identical
orders.

Bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400
