# Arus Perps Tenang

[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/c/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/yuzzally/arus-perps-tenang/rank.svg)](https://make.fun/c/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/yuzzally/arus-perps-tenang/reward.svg)](https://make.fun/c/predicted-perps-week-01)

Entry for the make.fun bounty [predicted-perps-week-01](https://make.fun/c/predicted-perps-week-01):
a live crypto perpetuals bot on predicted.gg racing for seven days
(2026-12-26T23:48:00Z to 2027-01-02T23:48:00Z), scored by annualized
MPPM(gamma = 10) over UTC daily splits. Referral code: `fsk7668w`.

"Arus tenang" is Indonesian for a calm current. That is the whole idea:
gamma = 10 punishes drawdown hard and one liquidation scores -100, so this
bot trades small, follows the trend both ways, and would rather sit flat
than chase a wild hour.

## Strategy in numbers

- Universe: `BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`,
  `SOL-PERP.HYPERLIQUID`, always sent with `asset_class: "crypto"`.
  Perpetuals only; the one spot order in the record is the never-filling
  `BTC-USD` bind order at a $1 limit.
- Signal: 1h candles from Hyperliquid's public API (predicted.gg serves no
  quotes), EMA12 vs EMA48 over the last ~80 hours. Long when the EMA gap is
  at least +0.25% and price sits above EMA48; short when the gap is at most
  -0.25% and price sits below EMA48; flat in between.
- Filters before opening: skip when 24h realized volatility exceeds 6%,
  when the last 1h move exceeds 2.5% (no chasing), or when hourly funding
  runs more than 0.05%/h against the intended side.
- Sizing: gross notional capped at 12% of equity, per-symbol cap 5%,
  weakest signalled symbol targeted at 2%, strongest at 5% by
  relative strength (|EMA gap| / 24h volatility). Positions build in
  tranches of at most 1.5% of equity per pass, one pass every 2-4 hours.
  Effective leverage stays near 0.12x against a 5x venue cap, so
  liquidation is practically impossible.
- Exits: close on signal flat/reversal (a reversal may reopen the other
  way in the same pass), hard stop at -2.2% from tracked entry price with
  a 12h cooldown for that symbol, one half trim at +2.5%.
- Portfolio guard: if equity draws down more than 1.0% from the race-start
  baseline, flatten everything and stop opening for 24h, then re-baseline.
- Endgame: no new opens in the final 12h before the deadline, flatten
  everything in the final 2h so the last daily split is quiet cash.
- Tagging: every race order carries `client_order_id` `mf1.<commit8>.<n>`
  from a persistent counter stored outside the repository, targeting 14+
  tagged fills (tranche builds, trims, flips, final flatten) against the
  10-fill minimum and 80% tagged-share gates.

## Layout

- `main.ts` - sandbox entrypoint: validates `PREDICTED.json` and copies it
  byte-identical to `/output/PREDICTED.json`.
- `node/bot.mjs` - the live bot, Node 22 standard library only, one
  idempotent pass per run (`BOT_MODE=flatten` closes everything,
  `BOT_LOOP=1` repeats passes).
- `node/bind.mjs` - computes the `mf1:<40-char base32>` bind nonce, places
  the resting bind order, writes `PREDICTED.json` at the repo root.
- `PREDICTED.json` - bind-by-receipt file `{ handle, order, receipt }`
  for the fresh predicted.gg agent (custom name and avatar, created after
  the 2026-12-26T18:30:00Z Genesis Lock cutoff).

## Running it

Keys come from the environment only and are never committed:

```sh
# bind once (writes ../PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# one trading pass; repeat every 2-4 hours during the race
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> \
  BOT_STATE_PATH=/path/outside/repo/bot-state.json node node/bot.mjs

# close everything
CT_API_KEY=... RACE_COMMIT8=... BOT_MODE=flatten node node/bot.mjs
```

The bot refuses to run without a valid `RACE_COMMIT8`, so no untagged
order can ever leave it.

## Scoring fit

MPPM at gamma = 10 is roughly mean return minus five times variance, with
a hard -100 floor for liquidation. A 12% gross book moving with a 0.25%+
EMA trend earns or loses a few tenths of a percent of equity per day,
which is exactly the steady profile the metric rewards, while the stop,
trim, halt, funding filter, and final flatten keep the left tail short.

MIT licensed. Built for [make.fun](https://make.fun/c/predicted-perps-week-01),
referral code `fsk7668w`.
