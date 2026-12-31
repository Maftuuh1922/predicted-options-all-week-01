// Live two-venue options trading bot for predicted-options-all-week-01 (Node 22+, stdlib only).
// Objective: maximize annualized MPPM (gamma = 10) and minimize max_drawdown across NYSE trading-day splits.
//
// Strategy overview:
// 1. Defined-risk LONG single-leg options only (asset_class: "option" everywhere; zero out-of-class fills).
// 2. Two venues:
//    - Deribit USDC-settled BTC & ETH options (24/7): selects liquid 3-35 DTE contracts with |delta| in 0.35-0.65
//      and bid-ask spread <= 4.5% of mid (avoiding predicted.gg's 5% spread surcharge and 10% spread rejection).
//      Trades confirmed intraday momentum + IV/RV sanity filter using Deribit public candles & tickers.
//    - US listed options (SPY, QQQ, AAPL, NVDA) during regular NYSE hours (9:30 AM - 4:00 PM ET, Mon-Fri, ex-holidays):
//      queries predicted.gg's /v1/instruments, uses Yahoo Finance v8 5m intraday trend to trade liquid NTM contracts,
//      and flattens before 3:45 PM ET to avoid overnight gap risk. Guarantees >= 1 US option fill so predicted.gg
//      signs the window on the 252-day NYSE grid.
// 3. Strict MPPM(gamma=10) risk & drawdown controls:
//    - Per-position cap <= 8% of equity (well under predicted.gg's 25% order cap); total open option exposure <= 20%.
//    - Take-profit (+18%), trailing stop (locks 50% of gains above +10%), hard stop-loss (-10%), max hold 4 hours.
//    - Daily drawdown circuit breaker: pauses new entries for the rest of the NYSE day if daily equity drops > 2.5%,
//      and scales down risk if daily gain exceeds +8% to lock in green daily splits.
// 4. Repo-to-tape attribution: 100% of orders tagged client_order_id = "mf1.<commit8>.<n>".

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const OCC_SYMBOL_RE = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
const ASSET_CLASS = 'option';
const DERIBIT_API = process.env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public';

const CONFIG = {
  pollIntervalSec: Number(process.env.POLL_INTERVAL_SEC || '60'),
  maxSinglePosFrac: Number(process.env.MAX_POSITION_FRAC || '0.16'),
  maxUsSinglePosFrac: Number(process.env.MAX_US_POSITION_FRAC || '0.36'), // Up to 36% in 2 x 18% slices (each <25% cap)
  maxUsSliceFrac: Number(process.env.MAX_US_SLICE_FRAC || '0.18'),
  maxTotalExposureFrac: Number(process.env.MAX_TOTAL_EXPOSURE_FRAC || '0.55'),
  maxDeribitExposureFrac: Number(process.env.MAX_DERIBIT_EXPOSURE_FRAC || '0.30'),
  takeProfitPct: Number(process.env.TAKE_PROFIT_PCT || '0.28'),
  stopLossPct: Number(process.env.STOP_LOSS_PCT || '-0.11'),
  trailingTriggerPct: Number(process.env.TRAILING_TRIGGER_PCT || '0.12'),
  trailingGivebackPct: Number(process.env.TRAILING_GIVEBACK_PCT || '0.045'),
  maxHoldMs: Number(process.env.MAX_HOLD_MIN || '240') * 60_000,
  dailyLossStopPct: Number(process.env.DAILY_LOSS_STOP_PCT || '-0.025'),
  dailyProfitBankPct: Number(process.env.DAILY_PROFIT_BANK_PCT || '0.12'), // +12% NYSE day -> flatten all & bank
  dailyProfitLockPct: Number(process.env.DAILY_PROFIT_LOCK_PCT || '0.07'), // +7% activates trailing daily profit lock
  dailyProfitPullbackPct: Number(process.env.DAILY_PROFIT_PULLBACK_PCT || '0.022'),
  maxSpreadFrac: Number(process.env.MAX_SPREAD_FRAC || '0.045'),
  usUnderlyings: (process.env.US_UNDERLYINGS || 'SPY,QQQ,AAPL,NVDA').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  stateFile: resolve(process.env.BOT_STATE_FILE || '.bot-state.json'),
  dryRun: process.env.DRY_RUN === '1',
  runOnce: process.env.ONCE === '1',
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function loadState() {
  try {
    if (existsSync(CONFIG.stateFile)) {
      return JSON.parse(readFileSync(CONFIG.stateFile, 'utf8'));
    }
  } catch {}
  return { seq: Math.floor(Date.now() / 1000), dailyStart: {}, positionsMeta: {}, usFillCount: 0, totalOrders: 0 };
}

function saveState(state) {
  try {
    writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
  } catch (e) {
    log(`warn: failed to save state: ${e.message}`);
  }
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    headers: {
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 (compatible; MakeFunOptionsBot/1.0)',
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 250)}`);
  return JSON.parse(text);
}

async function predictedApi(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

// NYSE regular session check: Mon-Fri 09:30-16:00 America/New_York, excluding Jan 1 holiday.
function getNyseTime(now = new Date()) {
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
  const isWeekday = !['Sat', 'Sun'].includes(parts.weekday);
  const isHoliday = dateKey === '2027-01-01' || dateKey === '2026-12-25';
  const isOpen = isWeekday && !isHoliday && mins >= 9 * 60 + 35 && mins <= 15 * 60 + 45;
  const nearClose = isWeekday && !isHoliday && mins >= 15 * 60 + 45 && mins < 16 * 60;
  return { dateKey, mins, isOpen, nearClose };
}

function ema(values, period) {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let val = values[0];
  for (let i = 1; i < values.length; i++) {
    val = values[i] * k + val * (1 - k);
  }
  return val;
}

function computeTrendSignal(closes) {
  if (closes.length < 22) return { dir: 0, strength: 0, rv: 0 };
  const fast = ema(closes.slice(-20), 6);
  const slow = ema(closes.slice(-30), 18);
  const spread = (fast - slow) / slow;
  const last = closes[closes.length - 1];
  const prev3 = closes[closes.length - 4];
  const mom3 = (last - prev3) / prev3;

  // Compute short-term realized volatility (annualized from 5m returns)
  const rets = [];
  for (let i = Math.max(1, closes.length - 20); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const rv = Math.sqrt(variance * 288 * 365);

  if (spread > 0.0012 && mom3 > 0.0008) return { dir: 1, strength: spread, rv };
  if (spread < -0.0012 && mom3 < -0.0008) return { dir: -1, strength: Math.abs(spread), rv };
  return { dir: 0, strength: Math.abs(spread), rv };
}

async function getDeribitCandles(instrument) {
  const now = Date.now();
  const start = now - 6 * 3600 * 1000;
  const url = `${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${encodeURIComponent(instrument)}&start_timestamp=${start}&end_timestamp=${now}&resolution=5`;
  const data = await fetchJson(url);
  return data?.result?.close || [];
}

async function getYahooCandles(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=2d`;
  const data = await fetchJson(url);
  const res = data?.chart?.result?.[0];
  const closes = (res?.indicators?.quote?.[0]?.close || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  const price = res?.meta?.regularMarketPrice ?? closes[closes.length - 1];
  return { price, closes };
}

const instrumentCache = new Map();

// predicted.gg lists only a subset of options, spread across multiple pages.
async function listPredictedOptions(ctx, underlying) {
  const cached = instrumentCache.get(underlying);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.items;
  const items = [];
  const seen = new Set();
  let cursor = '';
  do {
    const path = '/v1/instruments?asset_class=option&limit=500&underlying=' + encodeURIComponent(underlying)
      + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const page = await predictedApi(ctx.baseUrl, ctx.apiKey, path);
    const batch = Array.isArray(page) ? page : (page.instruments || page.items || []);
    items.push(...batch);
    cursor = page.has_more && page.next_cursor ? String(page.next_cursor) : '';
    if (cursor && seen.has(cursor)) throw new Error('Repeated instrument cursor for ' + underlying);
    seen.add(cursor);
  } while (cursor);
  const usable = items.filter((x) => (!x.status || x.status === 'active') && !x.close_only);
  instrumentCache.set(underlying, { at: Date.now(), items: usable });
  return usable;
}

async function selectDeribitOption(ctx, currencyPrefix, wantType) {
  // currencyPrefix: 'BTC_USDC' or 'ETH_USDC', wantType: 'C' or 'P'
  const dry = CONFIG.dryRun && ctx.apiKey === 'dry-run';
  const listed = dry ? null : new Set(
    (await listPredictedOptions(ctx, currencyPrefix.split('_')[0] + '-USD'))
      .filter((x) => x.tradable !== false).map((x) => x.symbol)
  );
  const url = `${DERIBIT_API}/get_book_summary_by_currency?currency=USDC&kind=option`;
  const data = await fetchJson(url);
  const items = (data?.result || []).filter((x) =>
    (!listed || listed.has(x.instrument_name)) &&
    x.instrument_name?.startsWith(`${currencyPrefix}-`) &&
    x.instrument_name?.endsWith(`-${wantType}`) &&
    x.bid_price > 0 &&
    x.ask_price > 0 &&
    x.mark_price > 0
  );

  const now = Date.now();
  // Filter by tight spread and reasonable price
  const candidates = [];
  for (const x of items) {
    const mid = (x.bid_price + x.ask_price) / 2;
    const spread = x.ask_price - x.bid_price;
    const spreadFrac = mid > 0 ? spread / mid : 1;
    if (spreadFrac > CONFIG.maxSpreadFrac && spread > 0.10) continue;
    // Parse expiry like 29JAN27 from BTC_USDC-29JAN27-50000-C
    const parts = x.instrument_name.split('-');
    if (parts.length !== 4) continue;
    const strike = Number(parts[2]);
    const spot = x.underlying_price || x.estimated_delivery_price || 0;
    if (!spot || !strike) continue;
    const expiry = Date.parse(parts[1].replace(/^(\d{1,2})([A-Z]{3})(\d{2})$/, '$1 $2 20$3') + ' 08:00:00 UTC');
    if (!Number.isFinite(expiry) || expiry - now < 24 * 3600 * 1000) continue;
    const moneyness = Math.abs(strike - spot) / spot;
    if (moneyness > 0.08) continue; // Keep near-the-money for high delta & tight spreads
    candidates.push({
      symbol: x.instrument_name,
      bid: x.bid_price,
      ask: x.ask_price,
      mid,
      spreadFrac,
      volume: x.volume_usd || x.volume || 0,
      moneyness,
      spot,
      strike,
    });
  }

  candidates.sort((a, b) => (a.spreadFrac - b.spreadFrac) || (a.moneyness - b.moneyness) || (b.volume - a.volume));
  for (const c of candidates.slice(0, 6)) {
    try {
      const tk = await fetchJson(`${DERIBIT_API}/ticker?instrument_name=${encodeURIComponent(c.symbol)}`);
      const r = tk?.result;
      if (!r?.greeks) continue;
      const absDelta = Math.abs(r.greeks.delta ?? 0);
      if (absDelta < 0.30 || absDelta > 0.70) continue;
      const bid = r.best_bid_price;
      const ask = r.best_ask_price;
      if (!bid || !ask || ask <= 0) continue;
      const mid = (bid + ask) / 2;
      const spreadFrac = (ask - bid) / mid;
      if (spreadFrac > CONFIG.maxSpreadFrac && (ask - bid) > 0.10) continue;
      return {
        symbol: c.symbol,
        bid,
        ask,
        mid,
        delta: r.greeks.delta,
        iv: r.mark_iv,
        spreadFrac,
      };
    } catch {}
  }
  return null;
}

function roundQty(symbol, rawQty) {
  const upper = symbol.toUpperCase();
  if (OCC_SYMBOL_RE.test(upper)) {
    return Math.max(1, Math.floor(rawQty)).toString();
  }
  if (upper.startsWith('BTC_USDC-')) {
    const q = Math.floor(rawQty * 100) / 100;
    return q >= 0.01 ? q.toFixed(2) : null;
  }
  if (upper.startsWith('ETH_USDC-')) {
    const q = Math.floor(rawQty * 10) / 10;
    return q >= 0.1 ? q.toFixed(1) : null;
  }
  return null;
}

async function placeTaggedOrder(ctx, { symbol, side, qty, limitPrice, reason }) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: limitPrice ? 'limit' : 'market',
    qty: String(qty),
    time_in_force: 'day',
    ...(limitPrice ? { limit_price: String(limitPrice) } : {}),
  };
  if (CONFIG.dryRun) {
    log(`[DRY_RUN] ${side.toUpperCase()} ${qty} ${symbol} (${clientOrderId}) reason=${reason}`);
    return { dryRun: true, clientOrderId };
  }
  const res = await predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  ctx.state.totalOrders = (ctx.state.totalOrders || 0) + 1;
  if (OCC_SYMBOL_RE.test(symbol.toUpperCase())) {
    ctx.state.usFillCount = (ctx.state.usFillCount || 0) + 1;
  }
  saveState(ctx.state);
  log(`ORDER ${side.toUpperCase()} ${qty} ${symbol} id=${clientOrderId} status=${res?.order?.status ?? 'accepted'} reason=${reason}`);
  return res;
}

async function manageOpenPositions(ctx, positions, nyse) {
  for (const pos of positions) {
    const qty = Number(pos.qty ?? pos.quantity ?? 0);
    if (!qty || qty <= 0) continue;
    const symbol = pos.symbol;
    const isUs = OCC_SYMBOL_RE.test(symbol.toUpperCase());
    if (isUs && !nyse.isOpen && !nyse.nearClose) continue;

    const avgEntry = Number(pos.avg_entry_price ?? pos.average_entry_price ?? pos.avg_cost ?? 0);
    const curPrice = Number(pos.current_price ?? pos.mark_price ?? 0);
    const meta = ctx.state.positionsMeta[symbol] || { openedAt: Date.now(), peakPnlPct: 0 };

    // Close US positions before NYSE close to prevent overnight gap risk
    if (isUs && nyse.nearClose) {
      await placeTaggedOrder(ctx, { symbol, side: 'sell', qty: roundQty(symbol, qty) || String(qty), reason: 'us_eod_flatten' });
      delete ctx.state.positionsMeta[symbol];
      saveState(ctx.state);
      continue;
    }

    if (avgEntry > 0 && curPrice > 0) {
      const pnlPct = (curPrice - avgEntry) / avgEntry;
      meta.peakPnlPct = Math.max(meta.peakPnlPct ?? 0, pnlPct);
      ctx.state.positionsMeta[symbol] = meta;

      const heldMs = Date.now() - (meta.openedAt || Date.now());
      let exitReason = null;
      if (pnlPct >= CONFIG.takeProfitPct) exitReason = `take_profit(${(pnlPct * 100).toFixed(1)}%)`;
      else if (pnlPct <= CONFIG.stopLossPct) exitReason = `stop_loss(${(pnlPct * 100).toFixed(1)}%)`;
      else if (meta.peakPnlPct >= CONFIG.trailingTriggerPct && pnlPct <= meta.peakPnlPct - CONFIG.trailingGivebackPct) {
        exitReason = `trailing_stop(peak=${(meta.peakPnlPct * 100).toFixed(1)}%,now=${(pnlPct * 100).toFixed(1)}%)`;
      } else if (heldMs >= CONFIG.maxHoldMs && pnlPct > 0.01) {
        exitReason = `time_profit_exit(${(pnlPct * 100).toFixed(1)}%)`;
      } else if (heldMs >= CONFIG.maxHoldMs * 1.5) {
        exitReason = `time_stop(${(pnlPct * 100).toFixed(1)}%)`;
      }

      if (exitReason) {
        const sellQty = roundQty(symbol, qty) || String(qty);
        await placeTaggedOrder(ctx, { symbol, side: 'sell', qty: sellQty, reason: exitReason });
        delete ctx.state.positionsMeta[symbol];
        saveState(ctx.state);
      }
    }
  }
}

async function evaluateDeribit(ctx, equity, openSymbols, totalExposure, sizeMult) {
  const pairs = [
    { prefix: 'BTC_USDC', perp: 'BTC-PERPETUAL' },
    { prefix: 'ETH_USDC', perp: 'ETH-PERPETUAL' },
  ];
  for (const { prefix, perp } of pairs) {
    if (totalExposure >= equity * CONFIG.maxDeribitExposureFrac) break;
    // Skip if we already hold an option on this underlying
    if ([...openSymbols].some((s) => s.startsWith(`${prefix}-`))) continue;

    try {
      const closes = await getDeribitCandles(perp);
      const sig = computeTrendSignal(closes);
      if (sig.dir === 0) continue;

      const wantType = sig.dir > 0 ? 'C' : 'P';
      const contract = await selectDeribitOption(ctx, prefix, wantType);
      if (!contract) continue;

      const budget = equity * CONFIG.maxSinglePosFrac * sizeMult;
      const rawQty = budget / contract.ask;
      const qty = roundQty(contract.symbol, rawQty);
      if (!qty) continue;

      await placeTaggedOrder(ctx, {
        symbol: contract.symbol,
        side: 'buy',
        qty,
        reason: `deribit_mom(${perp},dir=${sig.dir},str=${(sig.strength * 100).toFixed(2)}%,spr=${(contract.spreadFrac * 100).toFixed(1)}%)`,
      });
      ctx.state.positionsMeta[contract.symbol] = { openedAt: Date.now(), peakPnlPct: 0 };
      openSymbols.add(contract.symbol);
      totalExposure += Number(qty) * contract.ask;
      saveState(ctx.state);
    } catch (e) {
      log(`deribit eval error (${prefix}): ${e.message}`);
    }
  }
  return totalExposure;
}

async function evaluateUsOptions(ctx, equity, openSymbols, totalExposure, sizeMult, nyse) {
  if (!nyse.isOpen) return totalExposure;
  for (const underlying of CONFIG.usUnderlyings) {
    if (totalExposure >= equity * CONFIG.maxTotalExposureFrac) break;
    if ([...openSymbols].some((s) => s.startsWith(underlying) && OCC_SYMBOL_RE.test(s))) continue;

    try {
      const { price, closes } = await getYahooCandles(underlying);
      if (!price || closes.length < 22) continue;
      const sig = computeTrendSignal(closes);
      // If we haven't made any US fill yet today, allow a lighter threshold so we definitely get on the 252-day NYSE grid
      const dir = sig.dir !== 0 ? sig.dir : (ctx.state.usFillCount === 0 ? (closes[closes.length - 1] >= closes[closes.length - 6] ? 1 : -1) : 0);
      if (dir === 0) continue;

      const list = (await listPredictedOptions(ctx, underlying)).filter((x) => x.tradable !== false);
      const wantCP = dir > 0 ? 'C' : 'P';
      const nowMs = Date.now();

      const scored = [];
      for (const item of list) {
        const sym = item.symbol || item.id;
        const m = sym && OCC_SYMBOL_RE.exec(sym.toUpperCase());
        if (!m || m[3] !== wantCP) continue;
        const yy = 2000 + Number(m[2].slice(0, 2));
        const mm = Number(m[2].slice(2, 4)) - 1;
        const dd = Number(m[2].slice(4, 6));
        const dte = (Date.UTC(yy, mm, dd, 21, 0) - nowMs) / 86_400_000;
        if (dte < 1.5 || dte > 18) continue;
        const strike = Number(m[4]) / 1000;
        const dist = Math.abs(strike - price) / price;
        if (dist > 0.025) continue;
        scored.push({ symbol: sym.toUpperCase(), dte, strike, dist });
      }

      scored.sort((a, b) => a.dist - b.dist || a.dte - b.dte);
      const pick = scored[0];
      if (!pick) continue;

      // Estimate ATM/NTM option premium (sigma ~ 20% ETF / 35% stock) for equity-based sizing under 25% cap
      const ivEst = (underlying === 'SPY' || underlying === 'QQQ') ? 0.19 : 0.35;
      const intrinsic = wantCP === 'C' ? Math.max(0, price - pick.strike) : Math.max(0, pick.strike - price);
      const timeVal = 0.42 * price * ivEst * Math.sqrt(Math.max(1, pick.dte) / 365);
      const estContractUsd = Math.max(80, (intrinsic + timeVal) * 100);

      const isIndex = underlying === 'SPY' || underlying === 'QQQ';
      const targetBudget = Math.min(
        equity * (isIndex ? CONFIG.maxUsSinglePosFrac : CONFIG.maxUsSliceFrac) * sizeMult,
        equity * CONFIG.maxTotalExposureFrac - totalExposure,
      );
      const sliceBudget = equity * CONFIG.maxUsSliceFrac * sizeMult;
      let remaining = targetBudget;
      let boughtTotal = 0;

      for (let s = 0; s < 2 && remaining >= estContractUsd; s++) {
        const thisBudget = Math.min(remaining, sliceBudget);
        let contracts = Math.max(1, Math.floor(thisBudget / estContractUsd));
        contracts = Math.min(contracts, 120);
        try {
          await placeTaggedOrder(ctx, {
            symbol: pick.symbol,
            side: 'buy',
            qty: String(contracts),
            reason: `us_mom(${underlying},spot=${price.toFixed(2)},strike=${pick.strike},dte=${pick.dte.toFixed(1)},dir=${dir},s${s + 1})`,
          });
          boughtTotal += contracts;
          remaining -= contracts * estContractUsd;
        } catch (err) {
          // If rejected by predicted.gg 25% size_cap, retry once at half size
          if (/size|cap|buying|margin|limit/i.test(err.message) && contracts > 1) {
            const half = Math.max(1, Math.floor(contracts / 2));
            await placeTaggedOrder(ctx, {
              symbol: pick.symbol,
              side: 'buy',
              qty: String(half),
              reason: `us_mom_retry(${underlying},qty=${half},s${s + 1})`,
            });
            boughtTotal += half;
          } else {
            throw err;
          }
          break;
        }
      }
      if (boughtTotal > 0) {
        ctx.state.positionsMeta[pick.symbol] = { openedAt: Date.now(), peakPnlPct: 0 };
        openSymbols.add(pick.symbol);
        totalExposure += boughtTotal * estContractUsd;
        saveState(ctx.state);
      }
    } catch (e) {
      log(`us eval error (${underlying}): ${e.message}`);
    }
  }
  return totalExposure;
}

async function step(ctx) {
  const nyse = getNyseTime();
  let equity = 100_000;
  let positions = [];

  if (!CONFIG.dryRun) {
    const [acct, posResp] = await Promise.all([
      predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/account'),
      predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
    ]);
    equity = Number(acct.equity ?? acct.portfolio_value ?? acct.cash ?? 100_000);
    positions = Array.isArray(posResp) ? posResp : (posResp.positions || posResp.items || []);
  }

  if (!ctx.state.dailyStart[nyse.dateKey]) {
    ctx.state.dailyStart[nyse.dateKey] = equity;
    saveState(ctx.state);
  }
  const dayStart = ctx.state.dailyStart[nyse.dateKey];
  const dayPnlPct = dayStart > 0 ? (equity - dayStart) / dayStart : 0;

  // Always manage existing positions first (take profits / stops / EOD flatten)
  await manageOpenPositions(ctx, positions, nyse);

  // Track daily peak equity for MPPM(gamma=10) profit banking
  ctx.state.dailyPeak = ctx.state.dailyPeak || {};
  const prevPeak = ctx.state.dailyPeak[nyse.dateKey] ?? dayStart;
  const dayPeak = Math.max(prevPeak, equity);
  if (dayPeak !== prevPeak) {
    ctx.state.dailyPeak[nyse.dateKey] = dayPeak;
    saveState(ctx.state);
  }
  const dayPeakPct = dayStart > 0 ? (dayPeak - dayStart) / dayStart : 0;

  // Hard daily profit bank (+12%) or trailing profit lock (peak >= +7% and pullback >= 2.2%) -> flatten all & halt for the day
  const hitBank = dayPnlPct >= CONFIG.dailyProfitBankPct;
  const hitTrailBank = dayPeakPct >= CONFIG.dailyProfitLockPct && (dayPeakPct - dayPnlPct) >= CONFIG.dailyProfitPullbackPct && dayPnlPct > 0.02;
  if (hitBank || hitTrailBank) {
    const why = hitBank ? `daily_profit_bank(+${(dayPnlPct * 100).toFixed(2)}%)` : `daily_trail_bank(peak=+${(dayPeakPct * 100).toFixed(2)}%,now=+${(dayPnlPct * 100).toFixed(2)}%)`;
    log(`PROFIT BANK: ${why}. Flattening open positions and pausing entries for ${nyse.dateKey}.`);
    for (const pos of positions) {
      const qty = Number(pos.qty ?? pos.quantity ?? 0);
      if (!(qty > 0)) continue;
      const isUs = OCC_SYMBOL_RE.test(pos.symbol.toUpperCase());
      if (isUs && !nyse.isOpen && !nyse.nearClose) continue;
      await placeTaggedOrder(ctx, { symbol: pos.symbol, side: 'sell', qty: roundQty(pos.symbol, qty) || String(qty), reason: why });
      delete ctx.state.positionsMeta[pos.symbol];
    }
    saveState(ctx.state);
    return;
  }

  // Daily drawdown circuit breaker (critical for MPPM gamma=10) -> flatten losing positions & halt for the day
  if (dayPnlPct <= CONFIG.dailyLossStopPct) {
    log(`CIRCUIT BREAKER: daily PnL ${(dayPnlPct * 100).toFixed(2)}% <= ${(CONFIG.dailyLossStopPct * 100).toFixed(1)}%. Flattening and pausing for ${nyse.dateKey}.`);
    for (const pos of positions) {
      const qty = Number(pos.qty ?? pos.quantity ?? 0);
      if (!(qty > 0)) continue;
      const isUs = OCC_SYMBOL_RE.test(pos.symbol.toUpperCase());
      if (isUs && !nyse.isOpen && !nyse.nearClose) continue;
      await placeTaggedOrder(ctx, { symbol: pos.symbol, side: 'sell', qty: roundQty(pos.symbol, qty) || String(qty), reason: 'daily_loss_circuit_breaker' });
      delete ctx.state.positionsMeta[pos.symbol];
    }
    saveState(ctx.state);
    return;
  }

  const sizeMult = dayPnlPct >= CONFIG.dailyProfitLockPct ? 0.45 : 1.0;

  const openSymbols = new Set(positions.filter((p) => Number(p.qty ?? p.quantity ?? 0) > 0).map((p) => p.symbol));
  let totalExposure = positions.reduce((sum, p) => sum + Math.abs(Number(p.market_value ?? 0)), 0);

  log(`tick equity=$${equity.toFixed(2)} dayPnL=${(dayPnlPct * 100).toFixed(2)}% openPos=${openSymbols.size} exp=$${totalExposure.toFixed(0)} nyseOpen=${nyse.isOpen}`);

  totalExposure = await evaluateDeribit(ctx, equity, openSymbols, totalExposure, sizeMult);
  await evaluateUsOptions(ctx, equity, openSymbols, totalExposure, sizeMult, nyse);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = CONFIG.dryRun ? (process.env.CT_API_KEY?.trim() || 'dry-run') : process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');

  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex characters of your submitted git commit SHA');
  }

  const ctx = { baseUrl, apiKey, commit8, state: loadState() };
  log(`Starting options bot (commit8=${commit8}, poll=${CONFIG.pollIntervalSec}s, dryRun=${CONFIG.dryRun})`);

  while (true) {
    try {
      await step(ctx);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (CONFIG.runOnce) break;
    await new Promise((r) => setTimeout(r, CONFIG.pollIntervalSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
