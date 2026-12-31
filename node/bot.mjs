// Live predicted.gg options bot for predicted-options-all-week-01.
// Node 22+, stdlib only. Strategy rules live in ./strategy.mjs.
// Every race order is tagged client_order_id = mf1.<RACE_COMMIT8>.<n>.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  STRATEGY,
  classifySymbol,
  parseDeribitExpiryMs,
  parseOccExpiryMs,
  runCycle,
  spreadOk,
  trendSignal,
} from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'option';
const DERIBIT_API = process.env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public';

const RUNTIME = {
  pollIntervalSec: Number(process.env.POLL_INTERVAL_SEC || String(STRATEGY.pollHintSec)),
  stateFile: resolve(process.env.BOT_STATE_FILE || '.bot-state.json'),
  dryRun: process.env.DRY_RUN === '1',
  runOnce: process.env.ONCE === '1',
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function loadState() {
  try {
    if (existsSync(RUNTIME.stateFile)) return JSON.parse(readFileSync(RUNTIME.stateFile, 'utf8'));
  } catch {}
  return {
    seq: Math.floor(Date.now() / 1000),
    dailyStart: {},
    dailyPeak: {},
    haltedDays: {},
    entriesToday: {},
    positionsMeta: {},
    totalOrders: 0,
  };
}

function saveState(state) {
  try {
    writeFileSync(RUNTIME.stateFile, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`warn: failed to save state: ${err.message}`);
  }
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    headers: {
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 (compatible; MakeFunSteadyOptions/2.0)',
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 250)}`);
  return text ? JSON.parse(text) : {};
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

function pageItems(page) {
  if (Array.isArray(page)) return page;
  return page.items || page.positions || page.instruments || page.orders || page.fills || [];
}

const instrumentCache = new Map();

async function listPredictedOptions(ctx, underlying) {
  const cached = instrumentCache.get(underlying);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.items;
  const items = [];
  const seen = new Set();
  let cursor = '';
  do {
    const path = '/v1/instruments?asset_class=option&limit=500&underlying='
      + encodeURIComponent(underlying)
      + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const page = await predictedApi(ctx.baseUrl, ctx.apiKey, path);
    items.push(...pageItems(page));
    cursor = page.has_more && page.next_cursor ? String(page.next_cursor) : '';
    if (cursor && seen.has(cursor)) throw new Error(`Repeated instrument cursor for ${underlying}`);
    seen.add(cursor);
  } while (cursor);
  const usable = items.filter((x) => (!x.status || x.status === 'active') && !x.close_only && x.tradable !== false);
  instrumentCache.set(underlying, { at: Date.now(), items: usable });
  return usable;
}

async function getYahooCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=2d`;
  const data = await fetchJson(url);
  const result = data?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  const price = result?.meta?.regularMarketPrice ?? closes[closes.length - 1];
  return { price, closes };
}

async function getDeribitCloses(instrument) {
  const now = Date.now();
  const start = now - 8 * 3600 * 1000;
  const url = `${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${encodeURIComponent(instrument)}`
    + `&start_timestamp=${start}&end_timestamp=${now}&resolution=5`;
  const data = await fetchJson(url);
  return data?.result?.close || [];
}

const yahooAuth = { cookie: '', crumb: '', at: 0 };

async function refreshYahooAuth() {
  const ua = 'Mozilla/5.0 (compatible; MakeFunSteadyOptions/2.0)';
  const res = await fetch('https://fc.yahoo.com', {
    signal: AbortSignal.timeout(15_000),
    headers: { 'user-agent': ua },
  });
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  yahooAuth.cookie = cookies.map((c) => c.split(';')[0]).join('; ');
  const crumbRes = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    signal: AbortSignal.timeout(15_000),
    headers: {
      'user-agent': ua,
      ...(yahooAuth.cookie ? { cookie: yahooAuth.cookie } : {}),
    },
  });
  const crumb = (await crumbRes.text()).trim();
  if (!crumbRes.ok || !crumb || crumb.includes('{')) throw new Error('Yahoo crumb unavailable');
  yahooAuth.crumb = crumb;
  yahooAuth.at = Date.now();
}

async function yahooOptionChain(symbol, expiration) {
  if (!yahooAuth.crumb || Date.now() - yahooAuth.at > 30 * 60_000) await refreshYahooAuth();
  const qs = new URLSearchParams({ crumb: yahooAuth.crumb });
  if (expiration) qs.set('date', String(expiration));
  const url = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?${qs}`;
  try {
    return await fetchJson(url, {
      headers: yahooAuth.cookie ? { cookie: yahooAuth.cookie } : {},
    });
  } catch (err) {
    if (!/401|403/.test(err.message)) throw err;
    await refreshYahooAuth();
    qs.set('crumb', yahooAuth.crumb);
    return fetchJson(`https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?${qs}`, {
      headers: yahooAuth.cookie ? { cookie: yahooAuth.cookie } : {},
    });
  }
}

function quoteFromYahooContract(row) {
  const bid = Number(row?.bid ?? 0);
  const ask = Number(row?.ask ?? 0);
  const last = Number(row?.lastPrice ?? 0);
  if (bid > 0 && ask > 0 && ask >= bid) {
    return { bid, ask, last, iv: Number(row?.impliedVolatility ?? 0), synthetic: false };
  }
  // Premarket and some delayed chains print last without a live touch.
  if (last > 0) {
    return {
      bid: last * 0.992,
      ask: last * 1.008,
      last,
      iv: Number(row?.impliedVolatility ?? 0),
      synthetic: true,
    };
  }
  return null;
}

async function yahooQuoteForOcc(underlying, occSymbol, expiryUnix) {
  const chain = await yahooOptionChain(underlying, expiryUnix);
  const block = chain?.optionChain?.result?.[0]?.options?.[0];
  if (!block) return null;
  const rows = [...(block.calls || []), ...(block.puts || [])];
  const row = rows.find((r) => String(r.contractSymbol || '').toUpperCase() === occSymbol.toUpperCase());
  return quoteFromYahooContract(row);
}

async function deribitTicker(symbol) {
  const data = await fetchJson(`${DERIBIT_API}/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = data?.result;
  if (!r) return null;
  return {
    bid: Number(r.best_bid_price ?? 0),
    ask: Number(r.best_ask_price ?? 0),
    delta: Number(r.greeks?.delta ?? 0),
    iv: Number(r.mark_iv ?? 0),
    spot: Number(r.underlying_price ?? r.index_price ?? 0),
  };
}

async function pickUsContract(ctx, underlying, relaxSignal) {
  const listed = ctx.dryRun && ctx.apiKey === 'dry-run'
    ? null
    : await listPredictedOptions(ctx, underlying);
  const { price, closes } = await getYahooCloses(underlying);
  if (!(price > 0) || closes.length < 30) return null;
  const sig = trendSignal(closes);
  let dir = sig.dir;
  if (dir === 0 && relaxSignal) dir = closes[closes.length - 1] >= closes[closes.length - 8] ? 1 : -1;
  if (dir === 0) return null;
  const want = dir > 0 ? 'C' : 'P';

  const chainHead = await yahooOptionChain(underlying);
  const expirations = chainHead?.optionChain?.result?.[0]?.expirationDates || [];
  const now = Date.now();
  const chosenExp = expirations.find((ts) => {
    const dte = (ts * 1000 - now) / 86_400_000;
    return dte >= STRATEGY.usMinDte && dte <= STRATEGY.usMaxDte;
  });
  if (!chosenExp) return null;

  const chain = await yahooOptionChain(underlying, chosenExp);
  const block = chain?.optionChain?.result?.[0]?.options?.[0];
  const rows = want === 'C' ? (block?.calls || []) : (block?.puts || []);
  const listedSet = listed ? new Set(listed.map((x) => String(x.symbol || '').toUpperCase())) : null;
  const tickBySymbol = new Map((listed || []).map((x) => [String(x.symbol || '').toUpperCase(), Number(x.price_increment || 0.01)]));

  const scored = [];
  for (const row of rows) {
    const symbol = String(row.contractSymbol || '').toUpperCase();
    const info = classifySymbol(symbol);
    if (info.venue !== 'us' || info.cp !== want) continue;
    if (listedSet && !listedSet.has(symbol)) continue;
    const quote = quoteFromYahooContract(row);
    if (!quote || !spreadOk(quote.bid, quote.ask)) continue;
    if (quote.synthetic && !(quote.last >= STRATEGY.minUsPremium && quote.last <= STRATEGY.maxUsPremium)) continue;
    if (quote.ask < STRATEGY.minUsPremium || quote.ask > STRATEGY.maxUsPremium) continue;
    const dte = (parseOccExpiryMs(info.expiry) - now) / 86_400_000;
    if (dte < STRATEGY.usMinDte || dte > STRATEGY.usMaxDte) continue;
    const moneyness = Math.abs(info.strike - price) / price;
    if (moneyness > STRATEGY.usMaxMoneyness) continue;
    const mid = (quote.bid + quote.ask) / 2;
    scored.push({
      symbol,
      underlying,
      bid: quote.bid,
      ask: quote.ask,
      tick: tickBySymbol.get(symbol) || 0.01,
      spreadFrac: (quote.ask - quote.bid) / mid,
      moneyness,
      dte,
    });
  }
  scored.sort((a, b) => a.spreadFrac - b.spreadFrac || a.moneyness - b.moneyness);
  const pick = scored[0];
  if (!pick) return null;
  pick.reason = `us_trend(${underlying},dir=${dir},k=${pick.symbol},spr=${(pick.spreadFrac * 100).toFixed(1)}%)`;
  return pick;
}

async function pickDeribitContract(ctx, spec) {
  const closes = await getDeribitCloses(spec.perp);
  const sig = trendSignal(closes);
  if (sig.dir === 0) return null;
  const want = sig.dir > 0 ? 'C' : 'P';
  const listed = ctx.dryRun && ctx.apiKey === 'dry-run'
    ? null
    : new Set((await listPredictedOptions(ctx, spec.listedUnderlying)).map((x) => String(x.symbol || '').toUpperCase()));

  const summary = await fetchJson(`${DERIBIT_API}/get_book_summary_by_currency?currency=USDC&kind=option`);
  const now = Date.now();
  const candidates = [];
  for (const row of summary?.result || []) {
    const symbol = String(row.instrument_name || '').toUpperCase();
    const info = classifySymbol(symbol);
    if (info.venue !== 'deribit' || info.underlying !== spec.prefix || info.cp !== want) continue;
    if (listed && !listed.has(symbol)) continue;
    const bid = Number(row.bid_price ?? 0);
    const ask = Number(row.ask_price ?? 0);
    if (!spreadOk(bid, ask, STRATEGY.hardSpreadFrac)) continue;
    const expiry = parseDeribitExpiryMs(info.expiry);
    const dte = (expiry - now) / 86_400_000;
    if (!(dte >= STRATEGY.deribitMinDte && dte <= STRATEGY.deribitMaxDte)) continue;
    const spot = Number(row.underlying_price || row.estimated_delivery_price || 0);
    if (!(spot > 0) || !(info.strike > 0)) continue;
    const moneyness = Math.abs(info.strike - spot) / spot;
    if (moneyness > STRATEGY.deribitMaxMoneyness) continue;
    const mid = (bid + ask) / 2;
    candidates.push({ symbol, bid, ask, mid, moneyness, spreadFrac: (ask - bid) / mid, dte, spot });
  }
  candidates.sort((a, b) => a.spreadFrac - b.spreadFrac || a.moneyness - b.moneyness);

  for (const c of candidates.slice(0, 8)) {
    const tk = await deribitTicker(c.symbol);
    if (!tk || !spreadOk(tk.bid, tk.ask)) continue;
    const absDelta = Math.abs(tk.delta);
    if (absDelta < STRATEGY.minAbsDelta || absDelta > STRATEGY.maxAbsDelta) continue;
    return {
      symbol: c.symbol,
      underlying: spec.prefix,
      bid: tk.bid,
      ask: tk.ask,
      tick: 0.01,
      reason: `deribit_trend(${spec.prefix},dir=${sig.dir},delta=${tk.delta.toFixed(2)})`,
    };
  }
  return null;
}

async function placeTaggedOrder(ctx, order) {
  ctx.state.seq = (ctx.state.seq || 0) + 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: ASSET_CLASS,
    side: order.side,
    type: 'limit',
    qty: String(order.qty),
    limit_price: String(order.limitPrice),
    time_in_force: order.tif || 'day',
    ...(order.positionEffect ? { position_effect: order.positionEffect } : {}),
  };
  saveState(ctx.state);
  if (RUNTIME.dryRun) {
    log(`[DRY_RUN] ${order.side.toUpperCase()} ${order.qty} ${order.symbol} @ ${order.limitPrice} (${clientOrderId}) ${order.reason}`);
    return { dryRun: true, clientOrderId };
  }
  const res = await predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  ctx.state.totalOrders = (ctx.state.totalOrders || 0) + 1;
  saveState(ctx.state);
  log(`ORDER ${order.side.toUpperCase()} ${order.qty} ${order.symbol} @ ${order.limitPrice} id=${clientOrderId} status=${res?.order?.status ?? 'accepted'} ${order.reason}`);
  return res;
}

async function liveLimitForClose(symbol) {
  const info = classifySymbol(symbol);
  if (info.venue === 'deribit') {
    const tk = await deribitTicker(symbol);
    if (tk?.bid > 0) return { limit: tk.bid, tick: 0.01 };
  }
  if (info.venue === 'us') {
    const expiryMs = parseOccExpiryMs(info.expiry);
    const expiryUnix = Math.floor(Date.UTC(
      2000 + Number(info.expiry.slice(0, 2)),
      Number(info.expiry.slice(2, 4)) - 1,
      Number(info.expiry.slice(4, 6)),
    ) / 1000);
    try {
      const q = await yahooQuoteForOcc(info.underlying, symbol, expiryUnix);
      if (q?.bid > 0) return { limit: q.bid, tick: 0.01 };
    } catch (err) {
      log(`close quote ${symbol}: ${err.message}`);
    }
    void expiryMs;
  }
  return null;
}

function buildContext(base) {
  const ctx = {
    ...base,
    log,
    saveState,
    dryRun: RUNTIME.dryRun,
    async loadAccount() {
      if (RUNTIME.dryRun) {
        return { equity: 100_000, positions: [] };
      }
      const [acct, posResp] = await Promise.all([
        predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/account'),
        predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
      ]);
      return {
        equity: Number(acct.equity ?? acct.cash ?? 100_000),
        positions: pageItems(posResp),
      };
    },
    async countUsOptionFills() {
      if (RUNTIME.dryRun) return 0;
      try {
        const page = await predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/fills?limit=200');
        return pageItems(page).filter((f) => classifySymbol(f.symbol).venue === 'us').length;
      } catch {
        return 0;
      }
    },
    async cancelStaleOpens() {
      if (RUNTIME.dryRun) return;
      try {
        const page = await predictedApi(ctx.baseUrl, ctx.apiKey, '/v1/orders?status=open&limit=100');
        for (const order of pageItems(page)) {
          if (order.side !== 'buy') continue;
          const ageMs = Date.now() - Date.parse(order.accepted_at || order.updated_at || 0);
          if (ageMs < 90_000) continue;
          await predictedApi(ctx.baseUrl, ctx.apiKey, `/v1/orders/${encodeURIComponent(order.id)}`, { method: 'DELETE' });
          log(`cancel stale open ${order.symbol} ${order.id}`);
        }
      } catch (err) {
        log(`cancel scan: ${err.message}`);
      }
    },
    async pickUsContract(underlying, relaxSignal) {
      return pickUsContract(ctx, underlying, relaxSignal);
    },
    async pickDeribitContract(spec) {
      return pickDeribitContract(ctx, spec);
    },
    async openPosition({ symbol, qty, limitPrice, tif, reason }) {
      return placeTaggedOrder(ctx, { symbol, side: 'buy', qty, limitPrice, tif, reason });
    },
    async closePosition(symbol, qty, reason) {
      const info = classifySymbol(symbol);
      const quote = await liveLimitForClose(symbol);
      let limitPrice = quote?.limit;
      if (!(limitPrice > 0)) {
        const pos = (await ctx.loadAccount()).positions.find((p) => p.symbol === symbol);
        const mark = Number(pos?.mark_price ?? pos?.avg_cost ?? 0);
        limitPrice = mark > 0 ? mark * 0.98 : 0.01;
      }
      const tick = quote?.tick || 0.01;
      const rounded = Math.max(tick, Math.floor((limitPrice / tick) + 1e-12) * tick);
      return placeTaggedOrder(ctx, {
        symbol,
        side: 'sell',
        qty,
        limitPrice: Number(rounded.toFixed(4)),
        tif: info.venue === 'deribit' ? 'gtc' : 'day',
        positionEffect: 'close',
        reason,
      });
    },
  };
  return ctx;
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = RUNTIME.dryRun ? (process.env.CT_API_KEY?.trim() || 'dry-run') : process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');

  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex characters of your submitted git commit SHA');
  }

  const ctx = buildContext({ baseUrl, apiKey, commit8, state: loadState() });
  log(`Starting steady-options bot (commit8=${commit8}, poll=${RUNTIME.pollIntervalSec}s, dryRun=${RUNTIME.dryRun})`);

  while (true) {
    try {
      await runCycle(ctx);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (RUNTIME.runOnce) break;
    await new Promise((r) => setTimeout(r, RUNTIME.pollIntervalSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

export { placeTaggedOrder, listPredictedOptions, pickUsContract, pickDeribitContract, buildContext };
