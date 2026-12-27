// Arus Perps Tenang - live crypto perpetuals bot for predicted-perps-week-01.
//
// One idempotent pass per run (ONCE style): read account + positions from
// predicted.gg, read 1h candles / mids / funding from Hyperliquid's public
// API (predicted.gg serves no quotes), then place at most one tranche order
// per symbol toward a small, volatility-aware trend target. Long or short,
// gross notional capped at 12% of equity, so leverage stays near 0.12x and
// liquidation is practically impossible. Scoring is MPPM(gamma=10) over UTC
// daily splits with a -100 floor for any liquidation, so this bot is built
// to be boring: small size, hard stops, a portfolio halt, flat at the end.
//
// Every race order is a crypto perpetual (<BASE>-PERP.HYPERLIQUID,
// asset_class "crypto") tagged client_order_id "mf1.<commit8>.<n>" with a
// persistent counter kept in a state file OUTSIDE the repository.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL base URL, default https://api.predicted.gg
//   BOT_STATE_PATH    state file path, default ../../bot-state.json
//   BOT_MODE          "pass" (default) or "flatten" (close everything)
//   BOT_LOOP          "1" to repeat passes every BOT_INTERVAL_SEC (default 10800)
//   RACE_DEADLINE     ISO deadline override, default 2027-01-02T23:48:00Z

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEADLINE = Date.parse(process.env.RACE_DEADLINE || '2027-01-02T23:48:00Z');
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_INFO = 'https://api.hyperliquid.xyz/info';

// Strategy constants. Gross cap 12% of equity is the whole risk budget:
// a 10% adverse move across every position costs about 1.2% of equity,
// and the 1% portfolio halt fires long before that.
const GROSS_CAP = 0.12; // max total |notional| / equity
const SYMBOL_CAP = 0.05; // max |notional| / equity per symbol
const SYMBOL_FLOOR = 0.02; // weakest signalled symbol still gets this target
const TRANCHE = 0.015; // max notional change per symbol per pass
const EMA_FAST = 12;
const EMA_SLOW = 48;
const GAP_MIN = 0.0025; // EMA gap must exceed 0.25% to take a side
const VOL_MAX_24H = 0.06; // skip opens when 24h realized vol exceeds 6%
const CHASE_MAX_1H = 0.025; // skip opens after a >2.5% one-hour move
const FUNDING_MAX = 0.0005; // skip opens when hourly funding >0.05% against us
const STOP_PCT = 0.022; // close a position down 2.2% from entry price
const TRIM_PCT = 0.025; // trim half once up 2.5% from entry price
const HALT_DRAWDOWN = 0.01; // flatten + stop opening 24h at 1% equity drawdown
const NO_OPEN_LAST_MS = 12 * 3600e3;
const FLATTEN_LAST_MS = 2 * 3600e3;
const COOLDOWN_MS = 12 * 3600e3; // after a stop-out, sit out that symbol

// Quantity decimals per coin. A 1.5%-of-equity tranche is about $1,500 on a
// $100k paper account: ~0.017 BTC, ~0.45 ETH, ~7 SOL at late-2026 prices,
// so these decimals keep rounding error far below 1% of a tranche while
// staying inside Hyperliquid-style size precision (BTC 5, ETH 4, SOL 3+).
const QTY_DECIMALS = { BTC: 5, ETH: 4, SOL: 3 };
const COINS = ['BTC', 'ETH', 'SOL'];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;

function stamp() {
  return new Date().toISOString();
}
function log(...args) {
  console.log(`[${stamp()}]`, ...args);
}

// ---------- predicted.gg API ----------

async function api(path, { method = 'GET', body, apiKey } = {}) {
  const headers = { accept: 'application/json', authorization: `Bearer ${apiKey}`, connection: 'close' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
  }
  return parsed;
}

// ---------- Hyperliquid public data ----------

async function hlInfo(payload) {
  const res = await fetch(HL_INFO, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status} for ${payload.type}`);
  return res.json();
}

async function fetchMids() {
  const mids = await hlInfo({ type: 'allMids' });
  const out = new Map();
  for (const coin of COINS) {
    const px = Number(mids?.[coin]);
    if (Number.isFinite(px) && px > 0) out.set(coin, px);
  }
  return out;
}

async function fetchCandles(coin, now) {
  const rows = await hlInfo({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - 80 * 3600e3, endTime: now },
  });
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ t: Number(r.t), close: Number(r.c) }))
    .filter((r) => Number.isFinite(r.close) && r.close > 0)
    .sort((a, b) => a.t - b.t);
}

// Hourly funding per coin; returns an empty map when unavailable so the
// pass proceeds without the funding filter instead of stalling.
async function fetchFunding() {
  try {
    const [meta, ctxs] = await hlInfo({ type: 'metaAndAssetCtxs' });
    const universe = meta?.universe ?? [];
    const out = new Map();
    universe.forEach((asset, i) => {
      if (COINS.includes(asset?.name)) {
        const rate = Number(ctxs?.[i]?.funding);
        if (Number.isFinite(rate)) out.set(asset.name, rate);
      }
    });
    return out;
  } catch (err) {
    log(`funding fetch failed, proceeding without it: ${err.message}`);
    return new Map();
  }
}

// ---------- signal math ----------

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let acc = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i += 1) {
    acc = values[i] * k + acc * (1 - k);
  }
  return acc;
}

// Realized volatility over the last 24 hourly log returns, as a fraction.
function realizedVol24h(closes) {
  const tail = closes.slice(-25);
  if (tail.length < 10) return null;
  let sumSq = 0;
  for (let i = 1; i < tail.length; i += 1) {
    const r = Math.log(tail[i] / tail[i - 1]);
    sumSq += r * r;
  }
  return Math.sqrt(sumSq);
}

function analyse(coin, closes, price) {
  const fast = ema(closes, EMA_FAST);
  const slow = ema(closes, EMA_SLOW);
  if (fast === null || slow === null || !(price > 0)) return null;
  const gap = (fast - slow) / slow;
  const vol = realizedVol24h(closes);
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const move1h = prev > 0 ? Math.abs(last / prev - 1) : 0;
  let side = 0;
  if (gap >= GAP_MIN && price > slow) side = 1;
  else if (gap <= -GAP_MIN && price < slow) side = -1;
  return {
    coin,
    price,
    gap,
    vol,
    move1h,
    side,
    strength: Math.abs(gap) / Math.max(vol ?? 0.01, 0.005),
    tooWild: (vol !== null && vol > VOL_MAX_24H) || move1h > CHASE_MAX_1H,
  };
}

// ---------- state ----------

function statePath() {
  return process.env.BOT_STATE_PATH
    ? resolve(process.env.BOT_STATE_PATH)
    : resolve(HERE, '..', '..', 'bot-state.json');
}

function loadState(path) {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      log(`state file unreadable, starting fresh: ${path}`);
    }
  }
  return { counter: 0, startEquity: null, haltUntil: 0, halted: false, entries: {}, cooldownUntil: {}, fills: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------- orders ----------

function formatQty(qty, coin) {
  const decimals = QTY_DECIMALS[coin] ?? 4;
  const scale = 10 ** decimals;
  const floored = Math.floor(qty * scale + 1e-9) / scale;
  if (!(floored > 0)) return null;
  return floored.toFixed(decimals).replace(/\.?0+$/, '');
}

async function placeOrder(ctx, { coin, side, qtyText, reason }) {
  ctx.state.counter += 1;
  const tag = `mf1.${ctx.commit8}.${ctx.state.counter}`;
  // Persist the counter before sending so a crash can never reuse a tag.
  saveState(ctx.stateFile, ctx.state);
  const request = {
    client_order_id: tag,
    symbol: symbolOf(coin),
    asset_class: 'crypto',
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: 'gtc',
  };
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: request, apiKey: ctx.apiKey });
    const status = accepted?.order?.status ?? 'accepted';
    const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    ctx.state.fills = (ctx.state.fills ?? 0) + 1;
    saveState(ctx.stateFile, ctx.state);
    log(`${side} ${qtyText} ${request.symbol} (${reason}) tag=${tag} order=${orderId} status=${status}`);
    return true;
  } catch (err) {
    log(`order refused ${side} ${qtyText} ${request.symbol} (${reason}) tag=${tag}: ${err.message}`);
    return false;
  }
}

// Close a whole position with the exact quantity held (sign stripped).
async function closePosition(ctx, coin, position, reason) {
  const qtyText = String(position.qtyText).replace(/^-/, '');
  if (!(Number(qtyText) > 0)) return false;
  const side = position.qty > 0 ? 'sell' : 'buy';
  const ok = await placeOrder(ctx, { coin, side, qtyText, reason });
  if (ok) delete ctx.state.entries[coin];
  return ok;
}

// ---------- one pass ----------

async function runPass(ctx) {
  const now = Date.now();
  const flattenMode = (process.env.BOT_MODE || 'pass').toLowerCase() === 'flatten';
  const msLeft = DEADLINE - now;

  const [account, posDoc] = await Promise.all([
    api('/v1/account', { apiKey: ctx.apiKey }),
    api('/v1/positions', { apiKey: ctx.apiKey }),
  ]);
  const equity = Number(account?.equity ?? account?.balance ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const positions = new Map();
  for (const p of posDoc?.items ?? posDoc?.positions ?? []) {
    const coin = String(p.symbol ?? '').match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
    if (coin) positions.set(coin, { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') });
  }
  log(`pass start equity=${equity.toFixed(2)} positions=${[...positions.entries()].map(([c, p]) => `${c}:${p.qty}`).join(' ') || 'none'} fills_so_far=${ctx.state.fills ?? 0}`);

  // Optional instrument filter: only trade symbols predicted.gg lists.
  let coins = [...COINS];
  try {
    const doc = await api('/v1/instruments', { apiKey: ctx.apiKey });
    const listed = new Set(
      (doc?.items ?? doc?.instruments ?? (Array.isArray(doc) ? doc : []))
        .map((x) => String(x?.symbol ?? x?.name ?? x ?? '')),
    );
    const kept = coins.filter((c) => listed.has(symbolOf(c)));
    if (kept.length > 0) coins = kept;
  } catch {
    // Endpoint shape unknown or unavailable; the three named perps stand.
  }

  // Prices failing must never block a flatten or halt close: those paths
  // only need positions, so a dead price feed degrades to "no opens".
  let mids = new Map();
  try {
    mids = await fetchMids();
  } catch (err) {
    log(`mid price fetch failed, opens disabled this pass: ${err.message}`);
  }
  const funding = await fetchFunding();
  const signals = new Map();
  for (const coin of coins) {
    const price = mids.get(coin);
    if (!price) {
      log(`${coin}: no mid price, skipped`);
      continue;
    }
    try {
      const candles = await fetchCandles(coin, now);
      const closes = candles.map((c) => c.close);
      const sig = analyse(coin, closes, price);
      if (sig) {
        signals.set(coin, sig);
        log(`${coin} px=${price} gap=${(sig.gap * 100).toFixed(3)}% vol24=${sig.vol === null ? 'n/a' : `${(sig.vol * 100).toFixed(2)}%`} move1h=${(sig.move1h * 100).toFixed(2)}% funding=${funding.has(coin) ? `${(funding.get(coin) * 100).toFixed(4)}%/h` : 'n/a'} side=${sig.side}`);
      } else {
        log(`${coin}: not enough candles (${closes.length}), no signal`);
      }
    } catch (err) {
      log(`${coin}: candle fetch failed, skipped: ${err.message}`);
    }
  }

  // Portfolio halt bookkeeping.
  if (ctx.state.startEquity === null || ctx.state.startEquity === undefined) {
    ctx.state.startEquity = equity;
  }
  let halted = now < (ctx.state.haltUntil ?? 0);
  if (!halted && ctx.state.halted) {
    // Halt expired: re-baseline so the same drawdown does not re-trigger.
    ctx.state.halted = false;
    ctx.state.startEquity = equity;
    log('halt expired, equity baseline reset');
  }
  const drawdown = 1 - equity / ctx.state.startEquity;
  const finalFlatten = flattenMode || msLeft <= FLATTEN_LAST_MS;
  if (!finalFlatten && !halted && drawdown > HALT_DRAWDOWN) {
    ctx.state.haltUntil = now + 24 * 3600e3;
    ctx.state.halted = true;
    halted = true;
    log(`portfolio halt: drawdown ${(drawdown * 100).toFixed(2)}% > 1%, flattening and pausing opens for 24h`);
  }
  const noOpens = finalFlatten || halted || msLeft <= NO_OPEN_LAST_MS;
  if (msLeft <= NO_OPEN_LAST_MS && !finalFlatten) log('inside final 12h: no new opens, exits only');

  if (finalFlatten || halted) {
    for (const [coin, position] of positions) {
      if (position.qty !== 0) {
        await closePosition(ctx, coin, position, finalFlatten ? 'final flatten' : 'portfolio halt');
      }
    }
    saveState(ctx.stateFile, ctx.state);
    log('pass done (flatten/halt)');
    return;
  }

  // Relative-strength targets for signalled coins.
  const signalled = [...signals.values()].filter((s) => s.side !== 0 && !s.tooWild);
  const maxStrength = Math.max(...signalled.map((s) => s.strength), 0);
  const targets = new Map();
  for (const sig of signalled) {
    const tilt = maxStrength > 0 ? sig.strength / maxStrength : 1;
    targets.set(sig.coin, SYMBOL_FLOOR + (SYMBOL_CAP - SYMBOL_FLOOR) * tilt);
  }
  const targetSum = [...targets.values()].reduce((a, b) => a + b, 0);
  if (targetSum > GROSS_CAP) {
    for (const [coin, frac] of targets) targets.set(coin, (frac * GROSS_CAP) / targetSum);
  }

  let grossUsed = 0;
  for (const [coin, position] of positions) {
    const px = mids.get(coin);
    if (px) grossUsed += Math.abs(position.qty) * px;
  }

  for (const coin of coins) {
    const sig = signals.get(coin);
    const position = positions.get(coin) ?? { qty: 0, qtyText: '0' };
    const price = mids.get(coin);
    if (!price) continue;
    const heldSide = Math.sign(position.qty);
    const entry = ctx.state.entries[coin];
    let closedThisPass = false;

    // 1) Hard stop on the tracked entry price.
    if (heldSide !== 0 && entry?.price > 0) {
      const pnlPct = heldSide * (price / entry.price - 1);
      if (pnlPct <= -STOP_PCT) {
        log(`${coin} stop: ${(pnlPct * 100).toFixed(2)}% from entry ${entry.price}`);
        if (await closePosition(ctx, coin, position, 'stop -2.2%')) {
          grossUsed -= Math.abs(position.qty) * price;
          ctx.state.cooldownUntil[coin] = now + COOLDOWN_MS;
          closedThisPass = true;
        }
        continue;
      }
      // 2) One profit trim of half the position.
      if (pnlPct >= TRIM_PCT && !entry.trimmed) {
        const halfText = formatQty(Math.abs(position.qty) / 2, coin);
        if (halfText) {
          const side = heldSide > 0 ? 'sell' : 'buy';
          if (await placeOrder(ctx, { coin, side, qtyText: halfText, reason: 'trim half +2.5%' })) {
            entry.trimmed = true;
            grossUsed -= Number(halfText) * price;
          }
        }
        continue;
      }
    }

    // 3) Signal gone or reversed: close; a reversal may reopen below.
    if (heldSide !== 0 && sig && sig.side !== heldSide) {
      const reason = sig.side === 0 ? 'signal flat' : 'signal reversal';
      if (await closePosition(ctx, coin, position, reason)) {
        grossUsed -= Math.abs(position.qty) * price;
        closedThisPass = true;
        position.qty = 0;
        position.qtyText = '0';
      } else {
        continue;
      }
    }
    if (!sig || sig.side === 0 || noOpens) continue;
    if (sig.tooWild) {
      log(`${coin}: too wild to open (vol/move filter)`);
      continue;
    }
    if (now < (ctx.state.cooldownUntil[coin] ?? 0)) {
      log(`${coin}: in stop-out cooldown, no open`);
      continue;
    }
    // Funding filter: longs pay when funding is positive, shorts pay when
    // it is negative; skip when the hourly rate against us is extreme.
    const rate = funding.get(coin);
    if (rate !== undefined && sig.side * rate > FUNDING_MAX) {
      log(`${coin}: funding ${(rate * 100).toFixed(4)}%/h against side ${sig.side}, no open`);
      continue;
    }

    // 4) Move one tranche toward the tilted target.
    const targetFrac = targets.get(coin) ?? SYMBOL_FLOOR;
    const targetNotional = equity * targetFrac;
    const currentNotional = Math.abs(position.qty) * price;
    const room = Math.min(
      TRANCHE * equity,
      targetNotional - currentNotional,
      GROSS_CAP * equity - grossUsed,
      // One order may add at most 25% of equity; a tranche is far below.
      0.2 * equity,
    );
    if (room < equity * 0.002) {
      log(`${coin}: at target ${(targetFrac * 100).toFixed(2)}% (held $${currentNotional.toFixed(2)}), no tranche`);
      continue;
    }
    const qtyText = formatQty(room / price, coin);
    if (!qtyText) {
      log(`${coin}: tranche qty rounds to zero at px=${price}, skipped`);
      continue;
    }
    const side = sig.side > 0 ? 'buy' : 'sell';
    const reason = closedThisPass ? 'flip open tranche' : currentNotional > 0 ? 'add tranche' : 'open tranche';
    if (await placeOrder(ctx, { coin, side, qtyText, reason })) {
      const addedQty = Number(qtyText);
      const prev = ctx.state.entries[coin];
      if (prev?.price > 0 && currentNotional > 0) {
        const prevQty = Math.abs(position.qty);
        prev.price = (prev.price * prevQty + price * addedQty) / (prevQty + addedQty);
      } else {
        ctx.state.entries[coin] = { price, side: sig.side, trimmed: false, openedAt: stamp() };
      }
      grossUsed += addedQty * price;
    }
  }

  saveState(ctx.stateFile, ctx.state);
  log(`pass done gross=$${grossUsed.toFixed(2)} (${((grossUsed / equity) * 100).toFixed(2)}% of equity) fills_so_far=${ctx.state.fills ?? 0}`);
}

async function main() {
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be set to the first 8 hex characters of the submitted commit SHA; refusing to trade untagged');
  }
  const apiKey = (process.env.CT_API_KEY || '').trim();
  if (!apiKey) throw new Error('CT_API_KEY is required (never commit it)');
  const stateFile = statePath();
  const ctx = { apiKey, commit8, stateFile, state: loadState(stateFile) };
  log(`Arus Perps Tenang pass mode=${process.env.BOT_MODE || 'pass'} commit8=${commit8} state=${stateFile}`);
  if (process.env.BOT_LOOP === '1') {
    const intervalMs = Math.max(60, Number(process.env.BOT_INTERVAL_SEC) || 10800) * 1000;
    for (;;) {
      try {
        await runPass(ctx);
      } catch (err) {
        log(`pass error: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  } else {
    await runPass(ctx);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
