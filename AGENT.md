# AGENT.md - Arus Perps Tenang

Entry for make.fun `predicted-perps-week-01` (crypto perpetuals on
predicted.gg, MPPM gamma=10, deadline 2027-01-02T23:48:00Z).

- Sandbox: `main.ts` only validates and copies `PREDICTED.json` to
  `/output` byte-identical. No network, no secrets, Node 22 stdlib only.
- Live bot: `node/bot.mjs`, one pass per run. Env: `CT_API_KEY`,
  `RACE_COMMIT8` (required, bot refuses without it), `BOT_STATE_PATH`
  outside the repo, `BOT_MODE=flatten` to close everything.
- Bind: `node/bind.mjs` writes repo-root `PREDICTED.json`
  `{ handle, order, receipt }` from a resting BTC-USD $1 limit order
  carrying the `mf1:<40-char base32>` nonce. That spot order never fills;
  every race order is a `<BASE>-PERP.HYPERLIQUID` perp tagged
  `mf1.<commit8>.<n>`.
- Risk shape: gross cap 12% of equity, per-symbol 5%, tranche 1.5% per
  pass, EMA12/48 trend long/short, funding + volatility filters,
  -2.2% stop, +2.5% half trim, 1% portfolio halt, flat in the final 2h.
- Never commit API keys, `bot-state.json`, or agent-private files.
