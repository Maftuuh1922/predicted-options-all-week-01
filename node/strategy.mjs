// Risk-first options strategy for predicted-options-all-week-01.
// Goal: annualized MPPM(gamma=10). Negative NYSE days are expensive, so the
// book stays small, diversified, and flat overnight. Defined-risk long
// single-leg options only.

export const OCC_RE = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
export const DERIBIT_RE = /^(BTC_USDC|ETH_USDC)-(\d{1,2}[A-Z]{3}\d{2})-(\d+(?:\.\d+)?)-([CP])$/;

export const STRATEGY = {
  pollHintSec: 45,
  indexUnderlyings: ['SPY', 'QQQ', 'IWM'],
  singleNames: ['AAPL', 'MSFT'],
  deribit: [
    { prefix: 'BTC_USDC', listedUnderlying: 'BTC-USD', perp: 'BTC-PERPETUAL', minQty: 0.01, step: 0.01, decimals: 2 },
    { prefix: 'ETH_USDC', listedUnderlying: 'ETH-USD', perp: 'ETH-PERPETUAL', minQty: 0.1, step: 0.1, decimals: 1 },
  ],
  maxIndexFrac: 0.035,
  maxSingleNameFrac: 0.022,
  maxDeribitFrac: 0.025,
  maxSingleNameBookFrac: 0.04,
  maxTotalExposureFrac: 0.11,
  maxOpenPositions: 3,
  maxNewEntriesPerDay: 5,
  orderEquityCap: 0.20,
  dailyProfitBankPct: 0.0125,
  dailyTrailArmPct: 0.008,
  dailyTrailGivebackPct: 0.0035,
  dailySoftStopPct: -0.012,
  dailyLossStopPct: -0.025,
  takeProfitPct: 0.09,
  stopLossPct: -0.075,
  trailArmPct: 0.055,
  trailGivebackPct: 0.022,
  maxHoldMs: 95 * 60_000,
  staleHoldMs: 150 * 60_000,
  maxSpreadFrac: 0.035,
  hardSpreadFrac: 0.045,
  minUsPremium: 0.45,
  maxUsPremium: 18,
  usMinDte: 4,
  usMaxDte: 16,
  deribitMinDte: 5,
  deribitMaxDte: 28,
  minAbsDelta: 0.38,
  maxAbsDelta: 0.62,
  usMaxMoneyness: 0.018,
  deribitMaxMoneyness: 0.06,
  entryStartMin: 9 * 60 + 45,
  entryStopMin: 15 * 60 + 20,
  flattenMin: 15 * 60 + 42,
  closeMin: 16 * 60,
};

const NYSE_HOLIDAYS = new Set(['2026-12-25', '2027-01-01']);

export function nyseClock(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  const weekday = !['Sat', 'Sun'].includes(parts.weekday);
  const holiday = NYSE_HOLIDAYS.has(dateKey);
  const sessionDay = weekday && !holiday;
  return {
    dateKey,
    mins,
    sessionDay,
    rth: sessionDay && mins >= 9 * 60 + 30 && mins < STRATEGY.closeMin,
    entryWindow: sessionDay && mins >= STRATEGY.entryStartMin && mins <= STRATEGY.entryStopMin,
    flattenWindow: sessionDay && mins >= STRATEGY.flattenMin && mins < STRATEGY.closeMin,
  };
}

export function classifySymbol(symbol) {
  const upper = String(symbol || '').toUpperCase();
  const occ = OCC_RE.exec(upper);
  if (occ) {
    return {
      venue: 'us',
      symbol: upper,
      underlying: occ[1],
      expiry: occ[2],
      cp: occ[3],
      strike: Number(occ[4]) / 1000,
      multiplier: 100,
    };
  }
  const der = DERIBIT_RE.exec(upper);
  if (der) {
    return {
      venue: 'deribit',
      symbol: upper,
      underlying: der[1],
      expiry: der[2],
      strike: Number(der[3]),
      cp: der[4],
      multiplier: 1,
    };
  }
  return { venue: 'unknown', symbol: upper, underlying: upper, multiplier: 1 };
}

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let v = values[0];
  for (let i = 1; i < values.length; i++) v = values[i] * k + v * (1 - k);
  return v;
}

export function realizedVol(closes, barsPerYear) {
  if (closes.length < 8) return 0;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 5) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(Math.max(0, varSum) * barsPerYear);
}

export function trendSignal(closes) {
  if (!closes || closes.length < 30) return { dir: 0, strength: 0, rv: 0, drift: 0 };
  const fast = ema(closes.slice(-24), 8);
  const slow = ema(closes.slice(-36), 21);
  if (!(slow > 0)) return { dir: 0, strength: 0, rv: 0, drift: 0 };
  const spread = (fast - slow) / slow;
  const last = closes[closes.length - 1];
  const look = closes[closes.length - 7];
  const drift = look > 0 ? (last - look) / look : 0;
  const rv = realizedVol(closes.slice(-24), 78 * 252);
  const quiet = rv > 0 && rv < 0.55;
  if (quiet && spread > 0.0009 && drift > 0.0006) return { dir: 1, strength: spread, rv, drift };
  if (quiet && spread < -0.0009 && drift < -0.0006) return { dir: -1, strength: Math.abs(spread), rv, drift };
  return { dir: 0, strength: Math.abs(spread), rv, drift };
}

export function roundToIncrement(price, increment, mode) {
  const inc = Number(increment) > 0 ? Number(increment) : 0.01;
  const n = price / inc;
  const rounded = mode === 'up' ? Math.ceil(n - 1e-12) : Math.floor(n + 1e-12);
  const px = Math.max(inc, rounded * inc);
  const decimals = Math.max(0, (String(inc).split('.')[1] || '').length);
  return Number(px.toFixed(Math.min(8, decimals || 2)));
}

export function formatQty(info, rawQty) {
  if (info.venue === 'us') {
    const q = Math.floor(rawQty);
    return q >= 1 ? String(q) : null;
  }
  if (info.underlying === 'BTC_USDC') {
    const q = Math.floor(rawQty * 100) / 100;
    return q >= 0.01 ? q.toFixed(2) : null;
  }
  if (info.underlying === 'ETH_USDC') {
    const q = Math.floor(rawQty * 10) / 10;
    return q >= 0.1 ? q.toFixed(1) : null;
  }
  return null;
}

export function parseOccExpiryMs(yymmdd) {
  const yy = 2000 + Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4)) - 1;
  const dd = Number(yymmdd.slice(4, 6));
  return Date.UTC(yy, mm, dd, 21, 0, 0);
}

export function parseDeribitExpiryMs(token) {
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(token);
  if (!m) return NaN;
  return Date.parse(`${m[1]} ${m[2]} 20${m[3]} 08:00:00 UTC`);
}

export function spreadOk(bid, ask, maxFrac = STRATEGY.maxSpreadFrac) {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return false;
  const mid = (bid + ask) / 2;
  const spr = ask - bid;
  if (spr <= 0.10) return true;
  return mid > 0 && spr / mid <= maxFrac;
}

export function positionBudget(info, equity, sizeMult) {
  let frac = STRATEGY.maxDeribitFrac;
  if (info.venue === 'us' && STRATEGY.indexUnderlyings.includes(info.underlying)) frac = STRATEGY.maxIndexFrac;
  else if (info.venue === 'us') frac = STRATEGY.maxSingleNameFrac;
  return Math.min(equity * frac * sizeMult, equity * STRATEGY.orderEquityCap);
}

export function exposureOf(positions) {
  return positions.reduce((sum, p) => sum + Math.abs(Number(p.market_value ?? 0)), 0);
}

export function openLongs(positions) {
  return positions.filter((p) => Number(p.qty ?? 0) > 0);
}

function ensureDayState(state, dateKey, equity) {
  state.dailyStart = state.dailyStart || {};
  state.dailyPeak = state.dailyPeak || {};
  state.haltedDays = state.haltedDays || {};
  state.entriesToday = state.entriesToday || {};
  state.positionsMeta = state.positionsMeta || {};
  if (!state.dailyStart[dateKey]) state.dailyStart[dateKey] = equity;
  const start = state.dailyStart[dateKey];
  state.dailyPeak[dateKey] = Math.max(state.dailyPeak[dateKey] ?? start, equity);
  return {
    start,
    peak: state.dailyPeak[dateKey],
    pnlPct: start > 0 ? (equity - start) / start : 0,
    peakPct: start > 0 ? (state.dailyPeak[dateKey] - start) / start : 0,
  };
}

async function flattenAll(ctx, positions, clock, reason) {
  for (const pos of openLongs(positions)) {
    const info = classifySymbol(pos.symbol);
    if (info.venue === 'us' && !clock.rth) continue;
    const qty = formatQty(info, Number(pos.qty)) || String(pos.qty);
    await ctx.closePosition(pos.symbol, qty, reason);
    delete ctx.state.positionsMeta[pos.symbol];
  }
  ctx.saveState(ctx.state);
}

async function managePosition(ctx, pos, clock) {
  const info = classifySymbol(pos.symbol);
  if (info.venue === 'unknown') return;
  if (info.venue === 'us' && !clock.rth) return;

  const qtyNum = Number(pos.qty);
  const qty = formatQty(info, qtyNum) || String(qtyNum);
  const avg = Number(pos.avg_cost ?? pos.avg_entry_price ?? 0);
  const mark = Number(pos.mark_price ?? pos.current_price ?? 0);
  const meta = ctx.state.positionsMeta[pos.symbol] || { openedAt: Date.now(), peakPnlPct: 0 };
  ctx.state.positionsMeta[pos.symbol] = meta;

  if (info.venue === 'us' && clock.flattenWindow) {
    await ctx.closePosition(pos.symbol, qty, 'us_eod_flatten');
    delete ctx.state.positionsMeta[pos.symbol];
    return;
  }
  if (info.venue === 'deribit' && clock.flattenWindow) {
    await ctx.closePosition(pos.symbol, qty, 'deribit_eod_flatten');
    delete ctx.state.positionsMeta[pos.symbol];
    return;
  }
  if (!(avg > 0) || !(mark > 0)) return;

  const pnlPct = (mark - avg) / avg;
  meta.peakPnlPct = Math.max(meta.peakPnlPct ?? 0, pnlPct);
  const heldMs = Date.now() - (meta.openedAt || Date.now());
  let reason = null;
  if (pnlPct >= STRATEGY.takeProfitPct) reason = `take_profit(${(pnlPct * 100).toFixed(1)}%)`;
  else if (pnlPct <= STRATEGY.stopLossPct) reason = `stop_loss(${(pnlPct * 100).toFixed(1)}%)`;
  else if (meta.peakPnlPct >= STRATEGY.trailArmPct && pnlPct <= meta.peakPnlPct - STRATEGY.trailGivebackPct) {
    reason = `trail(${(meta.peakPnlPct * 100).toFixed(1)}%->${(pnlPct * 100).toFixed(1)}%)`;
  } else if (heldMs >= STRATEGY.maxHoldMs && pnlPct >= 0.012) {
    reason = `time_bank(${(pnlPct * 100).toFixed(1)}%)`;
  } else if (heldMs >= STRATEGY.staleHoldMs) {
    reason = `time_stop(${(pnlPct * 100).toFixed(1)}%)`;
  }
  if (!reason) return;
  await ctx.closePosition(pos.symbol, qty, reason);
  delete ctx.state.positionsMeta[pos.symbol];
}

function bookUsage(positions) {
  const underlyings = new Set();
  let singleNameValue = 0;
  for (const pos of openLongs(positions)) {
    const info = classifySymbol(pos.symbol);
    underlyings.add(info.underlying);
    if (info.venue === 'us' && STRATEGY.singleNames.includes(info.underlying)) {
      singleNameValue += Math.abs(Number(pos.market_value ?? 0));
    }
  }
  return { underlyings, singleNameValue, count: openLongs(positions).length };
}

async function maybeEnter(ctx, candidate, equity, positions, sizeMult, clock) {
  const usage = bookUsage(positions);
  if (usage.count >= STRATEGY.maxOpenPositions) return false;
  if (usage.underlyings.has(candidate.underlying)) return false;
  if ((ctx.state.entriesToday[clock.dateKey] || 0) >= STRATEGY.maxNewEntriesPerDay) return false;

  const info = classifySymbol(candidate.symbol);
  const budget = positionBudget(info, equity, sizeMult);
  const unitCost = candidate.ask * info.multiplier;
  if (!(unitCost > 0) || unitCost > budget) return false;

  let exposure = exposureOf(positions);
  if (exposure + unitCost > equity * STRATEGY.maxTotalExposureFrac) return false;
  if (STRATEGY.singleNames.includes(candidate.underlying)) {
    if (usage.singleNameValue + unitCost > equity * STRATEGY.maxSingleNameBookFrac) return false;
  }

  const rawQty = budget / unitCost;
  const qty = formatQty(info, rawQty);
  if (!qty) return false;
  const notional = Number(qty) * unitCost;
  if (notional > equity * STRATEGY.orderEquityCap) return false;

  const limit = roundToIncrement(candidate.ask + (candidate.tick || 0.01), candidate.tick || 0.01, 'up');
  await ctx.openPosition({
    symbol: candidate.symbol,
    qty,
    limitPrice: limit,
    tif: info.venue === 'deribit' ? 'gtc' : 'day',
    reason: candidate.reason,
  });
  ctx.state.positionsMeta[candidate.symbol] = { openedAt: Date.now(), peakPnlPct: 0 };
  ctx.state.entriesToday[clock.dateKey] = (ctx.state.entriesToday[clock.dateKey] || 0) + 1;
  ctx.saveState(ctx.state);
  return true;
}

export async function runCycle(ctx) {
  const clock = nyseClock();
  const snap = await ctx.loadAccount();
  const equity = snap.equity;
  let positions = snap.positions;
  const day = ensureDayState(ctx.state, clock.dateKey, equity);
  ctx.saveState(ctx.state);

  await ctx.cancelStaleOpens();

  for (const pos of openLongs(positions)) {
    try {
      await managePosition(ctx, pos, clock);
    } catch (err) {
      ctx.log(`manage ${pos.symbol}: ${err.message}`);
    }
  }
  ctx.saveState(ctx.state);

  const refreshed = await ctx.loadAccount();
  positions = refreshed.positions;
  const liveEquity = refreshed.equity;
  const liveDay = ensureDayState(ctx.state, clock.dateKey, liveEquity);

  const bankHit = liveDay.pnlPct >= STRATEGY.dailyProfitBankPct;
  const trailBank = liveDay.peakPct >= STRATEGY.dailyTrailArmPct
    && (liveDay.peakPct - liveDay.pnlPct) >= STRATEGY.dailyTrailGivebackPct
    && liveDay.pnlPct > 0.003;
  if (bankHit || trailBank) {
    const why = bankHit
      ? `daily_profit_bank(+${(liveDay.pnlPct * 100).toFixed(2)}%)`
      : `daily_trail_bank(peak=+${(liveDay.peakPct * 100).toFixed(2)}%)`;
    ctx.log(`BANK ${why}; flattening and halting ${clock.dateKey}`);
    ctx.state.haltedDays[clock.dateKey] = why;
    await flattenAll(ctx, positions, clock, why);
    return;
  }

  if (liveDay.pnlPct <= STRATEGY.dailyLossStopPct) {
    ctx.log(`STOP daily PnL ${(liveDay.pnlPct * 100).toFixed(2)}%; flattening ${clock.dateKey}`);
    ctx.state.haltedDays[clock.dateKey] = 'daily_loss_stop';
    await flattenAll(ctx, positions, clock, 'daily_loss_stop');
    return;
  }

  if (ctx.state.haltedDays[clock.dateKey]) {
    ctx.log(`halted ${clock.dateKey}: ${ctx.state.haltedDays[clock.dateKey]}`);
    return;
  }

  if (clock.flattenWindow) {
    await flattenAll(ctx, positions, clock, 'session_flatten');
    return;
  }

  const softStop = liveDay.pnlPct <= STRATEGY.dailySoftStopPct;
  const sizeMult = liveDay.pnlPct >= STRATEGY.dailyTrailArmPct ? 0.55 : 1;
  ctx.log(
    `tick eq=$${liveEquity.toFixed(2)} day=${(liveDay.pnlPct * 100).toFixed(2)}% `
    + `open=${openLongs(positions).length} rth=${clock.rth} entries=${clock.entryWindow && !softStop}`,
  );

  if (!clock.entryWindow || softStop) return;

  const usFills = await ctx.countUsOptionFills();
  const needUsPrint = usFills < 1 && clock.mins >= 11 * 60;

  const universe = [
    ...STRATEGY.indexUnderlyings.map((u) => ({ kind: 'us', underlying: u })),
    ...STRATEGY.singleNames.map((u) => ({ kind: 'us', underlying: u })),
    ...STRATEGY.deribit.map((d) => ({ kind: 'deribit', ...d })),
  ];

  for (const item of universe) {
    const latest = await ctx.loadAccount();
    positions = latest.positions;
    if (bookUsage(positions).count >= STRATEGY.maxOpenPositions) break;
    try {
      let candidate = null;
      if (item.kind === 'us') {
        candidate = await ctx.pickUsContract(item.underlying, needUsPrint && item.underlying === 'SPY');
      } else {
        candidate = await ctx.pickDeribitContract(item);
      }
      if (!candidate) continue;
      await maybeEnter(ctx, candidate, latest.equity, positions, sizeMult, clock);
    } catch (err) {
      ctx.log(`scan ${item.underlying || item.prefix}: ${err.message}`);
    }
  }
}
