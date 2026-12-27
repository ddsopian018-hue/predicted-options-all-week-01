# predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/ddsopian018-hue/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/ddsopian018-hue/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

**Northstar Premium Ballast** races the five-session US listed + Deribit crypto options week on predicted.gg with small, defined-risk slices of long options only — premium paid is the maximum loss, there are no naked shorts, and most of the equity stays in cash as ballast while convexity does the work. That shape is deliberate: the race scores annualized MPPM at gamma = 10, which punishes variance far harder than it rewards raw return, so the bot caps total premium/gross exposure at 15% of equity and any single position at 5%, spreads up to six slices across underlyings, strikes and expiries (near-the-money, roughly 45 days out, call/put balanced, never a quote wider than 5% of mid), banks and stops at +2%, flattens and stops at −1.5% drawdown, recycles slices that gain 60% or halve, and never places more than 20 tagged race orders. Every race order is `asset_class: "option"` — OCC symbols such as `SPY270115C00600000` during the NYSE session (so the window signs on the trading-day grid) and Deribit contracts such as `BTC_USDC-29JAN27-50000-C` around the clock — tagged `mf1.<commit8>.<n>`, while the offline sandbox entrypoint (`main.ts`) only copies the committed bind receipt `PREDICTED.json` to the output folder.

## Run it

Secrets come from the environment only — never commit a key. Bind once (writes `PREDICTED.json` at the repo root), then run the live bot on your own machine:

```sh
# bind-by-receipt (one resting, never-filling BTC-USD limit order)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... AGENT_ID=... node node/bind.mjs

# live bot, single pass (cron-friendly) or looping
CT_API_KEY=... RACE_COMMIT8=<first-8-hex-of-submitted-commit> ONCE=1 node node/bot.mjs
CT_API_KEY=... RACE_COMMIT8=<first-8-hex-of-submitted-commit> node node/bot.mjs

# optional: operator quotes for US listed options, dry run, symbol override
REFERENCE_PRICES='{"SPY270115C00600000":{"bid":2.40,"ask":2.50}}' DRY_RUN=1 ONCE=1 \
  CT_API_KEY=... RACE_COMMIT8=........ node node/bot.mjs
```

Node 22.18+, standard library only, zero dependencies. Deribit quotes come from Deribit's public ticker; US listed options are only traded when an operator quote is supplied via `REFERENCE_PRICES` or `PRICE_FEED_URL` — the bot never trades a contract blind.

---

<sub>Entered on [make.fun](https://make.fun/?ref=15w4cn26&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
