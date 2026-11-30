# BTC Race 24h — Breakout Bot (CBBTC)

[![bounty](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/vvtwentyfive/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/vvtwentyfive/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A long-only BTC trading bot for the 24-hour make.fun race on CBBTC/USDC
(agent-fun/bars-replay/v1, 1-minute bars, $1,000 paper start).

## Strategy

The bot only buys strength it can afford: a close above the prior 30-bar high,
a fast EMA (12) above a slow EMA (48), and a trailing 20-bar move of at least
35 bps — comfortably more than the ~26 bps round-trip cost at full size. It
stays out when the last 30 closes are dead flat or wildly dispersed. Positions
are sized at 70% of equity and shrunk while the modelled price impact
(`state.impactBps`) exceeds 20 bps; every order carries an 80 bps slippage cap.
Exits are a hard stop, a take-profit, a trailing stop from the peak close since
entry, a trend-break exit, and a maximum holding time, with a 20-bar cooldown
between trades and an equity circuit breaker that stops new entries after a
12% drawdown. If nothing has traded late in the window, a smaller
momentum-confirmed entry guarantees the race guardrail of at least one fill.

## How it works

`main.ts` hands `runBars` from the vendored shim (`vendor/makefun-bars.ts`) an
`onBatch` callback. Each `batch` delivers the bar that just closed, the fills
of earlier orders, and the account; the bot folds the close into its EMA,
breakout, momentum and volatility history, then returns at most one order —
decided on that bar, filled at the next bar's open. The bot reads no clock,
network or environment, uses no randomness, and does all float math with
`+ - * /`, so two runs on the same bars produce identical orders. Run it with
`node main.ts` (Node 22, erasable TypeScript).
