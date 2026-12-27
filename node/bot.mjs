// Live prediction market trading bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Designed for MPPM(gamma=10): low-variance diversified sizing, liquidity/spread/expiry filters,
// marketable-limit entries & exits, take-profit / stop-loss / time-based de-risking, daily loss limit,
// no blind averaging down, and persistent monotonic mf1.<commit8>.<n> order tagging.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COMMIT8_RE = /^[0-9a-f]{8}$/i;
export const ASSET_CLASS = 'prediction';
export const TIME_IN_FORCE = 'gtc';
const TRADED_SUFFIXES = ['_YES.POLYMARKET', '_NO.POLYMARKET'];
const RELAXED_MAX_SPREAD = 0.06;
const RELAXED_MIN_PRICE = 0.45;
const RELAXED_MAX_PRICE = 0.82;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const QTY_DECIMALS = 2;
const VENUE_MAX_ORDER_FRAC = 0.24; // predicted.gg hard cap is 25% of equity per order
const MARKETS_READ = 500;
const LOOKUP_MS = 900_000;

export function isTradedSymbol(symbol) {
  return TRADED_SUFFIXES.some((suffix) => symbol.endsWith(suffix));
}

export function validateCommit8(raw) {
  const commit8 = String(raw ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  return commit8;
}

export function formatClientOrderId(commit8, seq) {
  const valid = validateCommit8(commit8);
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new Error(`Invalid order sequence number: ${seq}`);
  }
  return `mf1.${valid}.${seq}`;
}

export function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

export function clampLimitPrice(price, side) {
  const clamped = Math.min(0.99, Math.max(0.01, price));
  const rounded =
    side === 'buy'
      ? Math.ceil(clamped * 100 - 1e-9) / 100
      : Math.floor(clamped * 100 + 1e-9) / 100;
  return Math.min(0.99, Math.max(0.01, rounded)).toFixed(2);
}

export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

export function loadConfig(env = process.env) {
  const get = (k) => env[k]?.trim();
  const baseUrl = get('PREDICTED_API_URL') || get('CT_API_URL') || 'https://api.predicted.gg';
  const apiKey = get('CT_API_KEY');
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const commit8 = validateCommit8(get('RACE_COMMIT8'));

  const num = (k, fb, lo, hi) => {
    const raw = get(k);
    if (!raw) return fb;
    const v = Number(raw);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb;
  };

  const symbols = (get('TRADE_SYMBOLS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const defaultStateFile = join(tmpdir(), `predicted-bot-state-${commit8}.json`);
  const stateFile = get('STATE_FILE') || defaultStateFile;

  return {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    stateFile,
    dryRun: get('DRY_RUN') === '1',
    runOnce: get('ONCE') === '1',
    pollSec: num('POLL_INTERVAL_SEC', 60, 10, 3600),
    orderCooldownSec: num('ORDER_COOLDOWN_SEC', 300, 0, 3600),
    targetContracts: Math.round(num('TARGET_CONTRACTS', 12, 8, 20)),
    maxPosFrac: num('MAX_POSITION_FRAC', 0.06, 0.01, 0.08),
    initialTrancheFrac: num('INITIAL_TRANCHE_FRAC', 0.03, 0.01, 0.06),
    maxTotalDeployedFrac: num('MAX_TOTAL_DEPLOYED_FRAC', 0.65, 0.15, 0.85),
    minPrice: num('MIN_PRICE', 0.52, 0.05, 0.65),
    maxPrice: num('MAX_PRICE', 0.78, 0.55, 0.95),
    maxSpread: num('MAX_SPREAD', 0.035, 0.005, 0.10),
    minVolume24h: num('MIN_VOLUME_24H', 10_000, 0, 1e9),
    minDaysToEnd: num('MIN_DAYS_TO_END', 10, 2, 365),
    deriskDaysToEnd: num('DERISK_DAYS_TO_END', 4, 1, 30),
    maxHoldHours: num('MAX_HOLD_HOURS', 96, 12, 720),
    takeProfitPct: num('TAKE_PROFIT_PCT', 0.10, 0.02, 0.50),
    stopLossPct: num('STOP_LOSS_PCT', 0.08, 0.02, 0.40),
    dailyLossLimitPct: num('DAILY_LOSS_LIMIT_PCT', 0.025, 0.005, 0.20),
    limitSlippageCap: num('LIMIT_SLIPPAGE_CAP', 0.01, 0.001, 0.03),
    signalThreshold: num('SIGNAL_THRESHOLD', 0.005, 0.001, 0.05),
    stopCooldownHours: num('STOP_COOLDOWN_HOURS', 6, 1, 72),
    startSeq: num('START_SEQ', 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

export function loadPersistedState(stateFile, startSeq = 0) {
  const floorSeq = Math.max(Math.floor(startSeq), Math.floor(Date.now() / 1000));
  const empty = {
    seq: floorSeq,
    dailyBaseline: null, // { day: 'YYYY-MM-DD', equity: number }
    entries: {}, // symbol -> { entryPrice, enteredAt, endsAt }
    cooldowns: {}, // symbol -> timestamp ms
    lastOrderAt: {}, // symbol -> timestamp ms
  };
  if (!stateFile || !existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      seq: Math.max(floorSeq, Number(parsed.seq) || 0),
      dailyBaseline: parsed.dailyBaseline ?? null,
      entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
      cooldowns: parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {},
      lastOrderAt: parsed.lastOrderAt && typeof parsed.lastOrderAt === 'object' ? parsed.lastOrderAt : {},
    };
  } catch {
    return empty;
  }
}

export function savePersistedState(stateFile, persisted) {
  if (!stateFile) return;
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] failed to persist state to ${stateFile}: ${err.message}`);
  }
}

export function createState(config, fetchImpl = globalThis.fetch) {
  const persisted = loadPersistedState(config.stateFile, config.startSeq);
  return {
    config,
    fetchImpl,
    persisted,
    history: new Map(), // symbol -> { at, prices: number[] }
    picks: [],
    nextPick: 0,
    tokens: new Map(), // symbol -> token_id
    counterTokens: new Map(), // symbol -> counterpart token_id (fallback pricing only)
    meta: new Map(), // symbol -> { volume, endsAt, slug, side }
    activeFilter: {
      minPrice: config.minPrice,
      maxPrice: config.maxPrice,
      maxSpread: config.maxSpread,
    },
    nextLookup: 0,
  };
}

async function apiJson(state, path, init = {}) {
  const url = `${state.config.baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await state.fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.config.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(state, url, init = {}) {
  const res = await state.fetchImpl(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

export async function findPolymarketContracts(state, symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

  for (let offset = 0; offset < MARKETS_READ && found.size < wanted.size; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const markets = await fetchJson(state, url);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const volume = Number(m.volume24hr) || 0;
      const endsAt = Date.parse(m.endDate);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, {
            symbol,
            slug: m.slug,
            side,
            token: tokens[i],
            counterToken: tokens[1 - i],
            volume,
            endsAt,
          });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

export async function fetchOrderBooks(state, tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson(state, 'https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs ?? []) {
    const bids = (doc.bids ?? [])
      .map((l) => ({ price: Number(l.price), size: Number(l.size ?? 1) }))
      .filter((l) => Number.isFinite(l.price) && l.price > 0 && l.size > 0);
    const asks = (doc.asks ?? [])
      .map((l) => ({ price: Number(l.price), size: Number(l.size ?? 1) }))
      .filter((l) => Number.isFinite(l.price) && l.price > 0 && l.size > 0);
    if (bids.length === 0 || asks.length === 0) continue;
    const bestBid = bids.reduce((a, b) => (b.price > a.price ? b : a));
    const bestAsk = asks.reduce((a, b) => (b.price < a.price ? b : a));
    if (bestAsk.price <= bestBid.price) continue;
    books.set(doc.asset_id, {
      bid: bestBid.price,
      ask: bestAsk.price,
      bidSize: bestBid.size,
      askSize: bestAsk.size,
      mid: (bestBid.price + bestAsk.price) / 2,
      spread: bestAsk.price - bestBid.price,
    });
  }
  return books;
}

export function invertOrderBook(book) {
  const bid = Number((1 - book.ask).toFixed(4));
  const ask = Number((1 - book.bid).toFixed(4));
  if (!(bid > 0 && ask < 1 && ask > bid)) return null;
  return {
    bid,
    ask,
    bidSize: book.askSize,
    askSize: book.bidSize,
    mid: (bid + ask) / 2,
    spread: ask - bid,
  };
}

async function resolveBooksWithFallback(state, items) {
  const primaryTokens = [...new Set(items.map((it) => it.token).filter(Boolean))];
  const books = await fetchOrderBooks(state, primaryTokens);

  const missingCounterTokens = [];
  for (const it of items) {
    if (!books.has(it.token) && it.counterToken && !books.has(it.counterToken)) {
      missingCounterTokens.push(it.counterToken);
    }
  }
  if (missingCounterTokens.length > 0) {
    const counterBooks = await fetchOrderBooks(state, [...new Set(missingCounterTokens)]);
    for (const [tok, b] of counterBooks) {
      books.set(tok, b);
    }
  }

  for (const it of items) {
    if (!books.has(it.token) && it.counterToken && books.has(it.counterToken)) {
      const inverted = invertOrderBook(books.get(it.counterToken));
      if (inverted) books.set(it.token, inverted);
    }
  }
  return books;
}

export function filterAndRankContracts(contracts, books, config, now = Date.now()) {
  const minEndMs = now + config.minDaysToEnd * DAY_MS;
  const passing = contracts.filter((c) => {
    if (!Number.isFinite(c.endsAt) || c.endsAt < minEndMs) return false;
    if ((c.volume ?? 0) < config.minVolume24h) return false;
    const book = books.get(c.token);
    if (!book) return false;
    if (book.mid < config.minPrice || book.mid > config.maxPrice) return false;
    if (book.spread > config.maxSpread) return false;
    return true;
  });

  // Ensure at most one side per market (prefer higher mid / favored side, then tighter spread)
  const byMarket = new Map();
  for (const c of passing) {
    const key = c.slug || c.symbol;
    const prev = byMarket.get(key);
    if (!prev) {
      byMarket.set(key, c);
      continue;
    }
    const bookCur = books.get(c.token);
    const bookPrev = books.get(prev.token);
    if (
      bookCur.mid > bookPrev.mid + 1e-9 ||
      (Math.abs(bookCur.mid - bookPrev.mid) <= 1e-9 && bookCur.spread < bookPrev.spread)
    ) {
      byMarket.set(key, c);
    }
  }

  return [...byMarket.values()]
    .sort((a, b) => {
      // Favor high volume and tighter spreads for low-variance execution.
      const bookA = books.get(a.token);
      const bookB = books.get(b.token);
      const scoreA = Math.log10(Math.max(10, a.volume)) - bookA.spread * 25;
      const scoreB = Math.log10(Math.max(10, b.volume)) - bookB.spread * 25;
      return scoreB - scoreA;
    })
    .slice(0, config.targetContracts);
}

export function selectContractsWithRelaxation(contracts, books, config, now = Date.now()) {
  const minRequired = Math.min(10, config.targetContracts);
  const strictFilter = {
    minPrice: config.minPrice,
    maxPrice: config.maxPrice,
    maxSpread: config.maxSpread,
  };
  const strictPicks = filterAndRankContracts(contracts, books, { ...config, ...strictFilter }, now);
  if (strictPicks.length >= minRequired) {
    return { picks: strictPicks, relaxation: 'none', effectiveFilter: strictFilter };
  }

  const spreadFilter = {
    minPrice: config.minPrice,
    maxPrice: config.maxPrice,
    maxSpread: Math.max(config.maxSpread, RELAXED_MAX_SPREAD),
  };
  const spreadPicks = filterAndRankContracts(contracts, books, { ...config, ...spreadFilter }, now);
  console.log(
    `[${new Date(now).toISOString()}] filter relaxation (step 1: spread <= ${spreadFilter.maxSpread.toFixed(3)}): ${strictPicks.length} -> ${spreadPicks.length} contracts`,
  );
  if (spreadPicks.length >= minRequired) {
    return { picks: spreadPicks, relaxation: 'spread', effectiveFilter: spreadFilter };
  }

  const bandFilter = {
    minPrice: Math.min(config.minPrice, RELAXED_MIN_PRICE),
    maxPrice: Math.max(config.maxPrice, RELAXED_MAX_PRICE),
    maxSpread: spreadFilter.maxSpread,
  };
  const bandPicks = filterAndRankContracts(contracts, books, { ...config, ...bandFilter }, now);
  console.log(
    `[${new Date(now).toISOString()}] filter relaxation (step 2: price [${bandFilter.minPrice.toFixed(2)}, ${bandFilter.maxPrice.toFixed(2)}], spread <= ${bandFilter.maxSpread.toFixed(3)}): ${spreadPicks.length} -> ${bandPicks.length} contracts`,
  );
  return { picks: bandPicks, relaxation: 'price_band', effectiveFilter: bandFilter };
}

async function pickContracts(state, now = Date.now()) {
  const listed = [];
  let cursor = '';
  do {
    const query = `/v1/instruments?asset_class=${ASSET_CLASS}&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await apiJson(state, query);
    for (const item of page.items ?? []) {
      if (item.tradable && !item.close_only && isTradedSymbol(item.symbol)) {
        listed.push(item.symbol);
      }
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);

  if (listed.length === 0) return [];

  const found = await findPolymarketContracts(state, listed);
  const contracts = [...found.values()];
  const books = await resolveBooksWithFallback(state, contracts);
  const { picks, effectiveFilter } = selectContractsWithRelaxation(contracts, books, state.config, now);
  state.activeFilter = effectiveFilter;

  for (const c of picks) {
    state.tokens.set(c.symbol, c.token);
    if (c.counterToken) state.counterTokens.set(c.symbol, c.counterToken);
    state.meta.set(c.symbol, { volume: c.volume, endsAt: c.endsAt, slug: c.slug, side: c.side });
  }
  return picks.map((c) => c.symbol);
}

async function resolveSymbols(state, positions, now = Date.now()) {
  if (state.config.symbols.length > 0) return state.config.symbols;
  if (now >= state.nextPick) {
    try {
      const picks = await pickContracts(state, now);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = now + DAY_MS;
      }
    } catch (err) {
      console.error(`[${new Date(now).toISOString()}] contract discovery failed: ${err.message}`);
    }
  }
  const held = [...positions.entries()]
    .filter(([sym, pos]) => pos.qty > 0 && isTradedSymbol(sym))
    .map(([sym]) => sym);
  return [...new Set([...held, ...state.picks])];
}

async function fetchQuotesForSymbols(state, symbols, now = Date.now()) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length > 0 && now >= state.nextLookup) {
    const found = await findPolymarketContracts(state, unknown);
    for (const [symbol, c] of found) {
      state.tokens.set(symbol, c.token);
      if (c.counterToken) state.counterTokens.set(symbol, c.counterToken);
      state.meta.set(symbol, { volume: c.volume, endsAt: c.endsAt, slug: c.slug, side: c.side });
    }
    state.nextLookup = now + LOOKUP_MS;
  }
  const known = symbols.filter((s) => state.tokens.has(s));
  const items = known.map((s) => ({
    symbol: s,
    token: state.tokens.get(s),
    counterToken: state.counterTokens.get(s),
  }));
  const books = await resolveBooksWithFallback(state, items);
  const quotes = new Map();
  for (const it of items) {
    const book = books.get(it.token);
    if (book) quotes.set(it.symbol, book);
  }
  return quotes;
}

export function computeSignal(prices, threshold = 0.005) {
  if (prices.length < 12) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(prices.slice(-4));
  const slow = mean(prices.slice(-12));
  if (!(slow > 0)) return 0;
  const diff = (fast - slow) / slow;
  if (diff > threshold) return 1;
  if (diff < -threshold) return -1;
  return 0;
}

export function updateDailyBaseline(persisted, equity, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (!persisted.dailyBaseline || persisted.dailyBaseline.day !== day) {
    persisted.dailyBaseline = { day, equity };
  }
  const startEq = persisted.dailyBaseline.equity;
  const dailyReturn = startEq > 0 ? (equity - startEq) / startEq : 0;
  return { day, startEq, dailyReturn };
}

export function buildMarketableLimitOrder({
  commit8,
  seq,
  symbol,
  side,
  qty,
  book,
  slippageCap,
  exactQtyText = null,
}) {
  const clientOrderId = formatClientOrderId(commit8, seq);
  const cross = Math.min(slippageCap, Math.max(0.005, book.spread * 0.5));
  const rawPrice = side === 'buy' ? book.ask + cross : book.bid - cross;
  const limitPrice = clampLimitPrice(rawPrice, side);
  const qtyText = exactQtyText ?? floorQty(qty);
  if (!(Number(qtyText) > 0)) return null;

  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'limit',
    qty: qtyText,
    limit_price: limitPrice,
    time_in_force: TIME_IN_FORCE,
  };
}

export function evaluateAction({
  symbol,
  pos,
  book,
  signal,
  equity,
  availableCash = Infinity,
  deployedNotional,
  entryRecord,
  cooldownUntil,
  lastOrderAt = 0,
  endsAt,
  dailyLossTripped,
  config,
  now,
}) {
  const currentValue = pos.qty * book.mid;
  const maxSymbolNotional = Math.min(equity * config.maxPosFrac, equity * VENUE_MAX_ORDER_FRAC);
  const maxTotalNotional = equity * config.maxTotalDeployedFrac;
  const cashBudget = Number.isFinite(availableCash) ? availableCash * 0.95 : Infinity;

  // Prevent rapid duplicate orders on the same symbol while a prior fill is settling
  if (lastOrderAt > 0 && now - lastOrderAt < config.orderCooldownSec * 1000) {
    return { action: 'hold', reason: 'order_cooldown' };
  }

  // 1. Existing position risk management (always allowed even if daily loss limit is tripped)
  if (pos.qty > 0) {
    const entryPrice = pos.avgEntryPrice > 0 ? pos.avgEntryPrice : entryRecord?.entryPrice || book.mid;
    const pnlPct = (book.mid - entryPrice) / entryPrice;
    const heldHours = entryRecord?.enteredAt ? (now - entryRecord.enteredAt) / HOUR_MS : 0;
    const daysToEnd = Number.isFinite(endsAt) ? (endsAt - now) / DAY_MS : Infinity;

    // Tighten stop-loss by half on a daily-loss-limit drawdown day to protect MPPM(gamma=10)
    const effectiveStopLoss = dailyLossTripped ? config.stopLossPct * 0.5 : config.stopLossPct;

    // Stop-loss: cut tail risk early
    if (pnlPct <= -effectiveStopLoss) {
      return { action: 'close', reason: `stop_loss (${(pnlPct * 100).toFixed(1)}%)`, setCooldown: true };
    }
    // Take-profit or near-boundary lock-in
    if (pnlPct >= config.takeProfitPct || book.mid >= 0.88 || book.mid <= 0.12) {
      return { action: 'close', reason: `take_profit (${(pnlPct * 100).toFixed(1)}%, mid=${book.mid.toFixed(2)})` };
    }
    // Time-based de-risking before resolution jump
    if (daysToEnd < config.deriskDaysToEnd) {
      return { action: 'close', reason: `expiry_derisk (${daysToEnd.toFixed(1)}d left)` };
    }
    // Stagnant position rotation
    if (heldHours >= config.maxHoldHours && pnlPct < 0.01) {
      return { action: 'close', reason: `stale_hold (${heldHours.toFixed(0)}h)` };
    }
    // Negative momentum trim/close
    if (signal === -1) {
      return { action: 'close', reason: 'negative_momentum' };
    }

    // Signal-based add ONLY on winners (no averaging down blindly)
    if (
      !dailyLossTripped &&
      signal === 1 &&
      book.mid >= entryPrice * 1.005 &&
      book.spread <= config.maxSpread &&
      book.mid >= config.minPrice &&
      book.mid <= config.maxPrice
    ) {
      const roomSymbol = maxSymbolNotional - currentValue;
      const roomTotal = maxTotalNotional - deployedNotional;
      const addNotional = Math.min(roomSymbol, roomTotal, cashBudget, equity * config.initialTrancheFrac);
      if (addNotional >= Math.max(5, equity * 0.008)) {
        return { action: 'buy', notional: addNotional, reason: 'momentum_add_winner' };
      }
    }
    return { action: 'hold', reason: 'within_bounds' };
  }

  // 2. Flat position: check whether we should open a small initial diversified tranche
  if (dailyLossTripped) {
    return { action: 'hold', reason: 'daily_loss_halt' };
  }
  if (cooldownUntil && now < cooldownUntil) {
    return { action: 'hold', reason: 'stop_cooldown' };
  }
  if (book.mid < config.minPrice || book.mid > config.maxPrice || book.spread > config.maxSpread) {
    return { action: 'hold', reason: 'quote_filter' };
  }
  if (Number.isFinite(endsAt) && (endsAt - now) / DAY_MS < config.deriskDaysToEnd) {
    return { action: 'hold', reason: 'too_close_to_expiry' };
  }
  // Do not enter against negative momentum
  if (signal === -1) {
    return { action: 'hold', reason: 'negative_signal_skip' };
  }

  const roomTotal = maxTotalNotional - deployedNotional;
  const tranche = Math.min(equity * config.initialTrancheFrac, maxSymbolNotional, roomTotal, cashBudget);
  if (tranche < Math.max(5, equity * 0.008)) {
    return { action: 'hold', reason: 'deployed_cap_reached' };
  }

  return {
    action: 'buy',
    notional: tranche,
    reason: signal === 1 ? 'signal_entry' : 'initial_diversified_entry',
  };
}

export async function runCycle(state, now = Date.now()) {
  const { config, persisted } = state;
  const [account, posList] = await Promise.all([
    apiJson(state, '/v1/account'),
    apiJson(state, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const rawCash = account.cash ?? account.buying_power;
  let availableCash = rawCash !== undefined && Number.isFinite(Number(rawCash)) ? Number(rawCash) : Infinity;

  const { dailyReturn } = updateDailyBaseline(persisted, equity, now);
  const dailyLossTripped = dailyReturn <= -config.dailyLossLimitPct;

  const positions = new Map();
  let deployedNotional = 0;
  for (const p of posList.items ?? []) {
    const symbol = String(p.symbol);
    const qty = Number(p.qty ?? 0);
    const avgEntryPrice = Number(p.avg_entry_price ?? p.avg_price ?? 0);
    const marketValue = Number(p.market_value ?? 0);
    positions.set(symbol, {
      qty,
      qtyText: String(p.qty ?? '0'),
      avgEntryPrice: Number.isFinite(avgEntryPrice) && avgEntryPrice > 0 ? avgEntryPrice : 0,
      marketValue: Number.isFinite(marketValue) ? marketValue : 0,
    });
    if (qty > 0 && marketValue > 0) deployedNotional += marketValue;
  }

  const symbols = await resolveSymbols(state, positions, now);
  const quotes = await fetchQuotesForSymbols(state, symbols, now);

  // If positions API didn't include market_value, estimate deployed notional from quotes
  if (deployedNotional === 0) {
    for (const [sym, pos] of positions) {
      if (pos.qty > 0) {
        const q = quotes.get(sym);
        if (q) deployedNotional += pos.qty * q.mid;
      }
    }
  }

  const intendedOrders = [];
  const submittedOrders = [];

  for (const symbol of symbols) {
    const book = quotes.get(symbol);
    if (!book) continue;

    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgEntryPrice: 0, marketValue: 0 };

    // Update rolling price history
    const prev = state.history.get(symbol);
    const prices = prev && now - prev.at <= 4 * config.pollSec * 1000 ? prev.prices : [];
    prices.push(book.mid);
    if (prices.length > 32) prices.shift();
    state.history.set(symbol, { at: now, prices });

    const signal = computeSignal(prices, config.signalThreshold);
    const meta = state.meta.get(symbol);
    const entryRecord = persisted.entries[symbol] ?? null;
    const endsAt = meta?.endsAt ?? entryRecord?.endsAt ?? NaN;

    const decision = evaluateAction({
      symbol,
      pos,
      book,
      signal,
      equity,
      availableCash,
      deployedNotional,
      entryRecord,
      cooldownUntil: persisted.cooldowns[symbol] ?? 0,
      lastOrderAt: persisted.lastOrderAt[symbol] ?? 0,
      endsAt,
      dailyLossTripped,
      config: { ...config, ...state.activeFilter },
      now,
    });

    if (decision.action === 'hold') continue;

    persisted.seq += 1;
    let orderRequest = null;

    if (decision.action === 'buy') {
      const estLimit = Number(clampLimitPrice(book.ask + Math.min(config.limitSlippageCap, Math.max(0.005, book.spread * 0.5)), 'buy'));
      const qty = decision.notional / estLimit;
      orderRequest = buildMarketableLimitOrder({
        commit8: config.commit8,
        seq: persisted.seq,
        symbol,
        side: 'buy',
        qty,
        book,
        slippageCap: config.limitSlippageCap,
      });
    } else if (decision.action === 'close') {
      orderRequest = buildMarketableLimitOrder({
        commit8: config.commit8,
        seq: persisted.seq,
        symbol,
        side: 'sell',
        qty: pos.qty,
        book,
        slippageCap: config.limitSlippageCap,
        exactQtyText: pos.qtyText,
      });
    }

    if (!orderRequest) {
      persisted.seq -= 1;
      continue;
    }

    intendedOrders.push({ order: orderRequest, reason: decision.reason, mid: book.mid });

    if (config.dryRun) {
      console.log(
        `[${new Date(now).toISOString()}] [DRY_RUN] ${orderRequest.side.toUpperCase()} ${orderRequest.qty} ${symbol} @ limit ${orderRequest.limit_price} id=${orderRequest.client_order_id} reason=${decision.reason}`,
      );
      persisted.lastOrderAt[symbol] = now;
      if (decision.action === 'buy') {
        const spent = Number(orderRequest.qty) * Number(orderRequest.limit_price);
        deployedNotional += spent;
        if (Number.isFinite(availableCash)) availableCash = Math.max(0, availableCash - spent);
        persisted.entries[symbol] = {
          entryPrice: Number(orderRequest.limit_price),
          enteredAt: now,
          endsAt: Number.isFinite(endsAt) ? endsAt : null,
        };
      } else {
        deployedNotional = Math.max(0, deployedNotional - pos.qty * book.mid);
        delete persisted.entries[symbol];
        if (decision.setCooldown) {
          persisted.cooldowns[symbol] = now + config.stopCooldownHours * HOUR_MS;
        }
      }
      continue;
    }

    try {
      const accepted = await apiJson(state, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const status = accepted.order?.status ?? 'accepted';
      submittedOrders.push({ order: orderRequest, orderId, status, reason: decision.reason });
      console.log(
        `[${new Date(now).toISOString()}] ${orderRequest.side.toUpperCase()} ${orderRequest.qty} ${symbol} @ limit ${orderRequest.limit_price} id=${orderRequest.client_order_id} order=${orderId} status=${status} reason=${decision.reason}`,
      );

      persisted.lastOrderAt[symbol] = now;
      if (decision.action === 'buy') {
        const spent = Number(orderRequest.qty) * Number(orderRequest.limit_price);
        deployedNotional += spent;
        if (Number.isFinite(availableCash)) availableCash = Math.max(0, availableCash - spent);
        if (!persisted.entries[symbol]) {
          persisted.entries[symbol] = {
            entryPrice: Number(orderRequest.limit_price),
            enteredAt: now,
            endsAt: Number.isFinite(endsAt) ? endsAt : null,
          };
        }
      } else {
        deployedNotional = Math.max(0, deployedNotional - pos.qty * book.mid);
        delete persisted.entries[symbol];
        if (decision.setCooldown) {
          persisted.cooldowns[symbol] = now + config.stopCooldownHours * HOUR_MS;
        }
      }
    } catch (err) {
      console.error(`[${new Date(now).toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }

  savePersistedState(config.stateFile, persisted);

  return {
    equity,
    dailyReturn,
    dailyLossTripped,
    symbolsChecked: symbols.length,
    intendedOrders,
    submittedOrders,
  };
}

async function main() {
  const config = loadConfig(process.env);
  const state = createState(config);

  console.log(
    `Starting predicted-predictions-week-01 bot (commit8=${config.commit8}, dryRun=${config.dryRun}, targetContracts=${config.targetContracts}, maxPosFrac=${config.maxPosFrac}, maxTotalDeployed=${config.maxTotalDeployedFrac}, stateFile=${config.stateFile})`,
  );

  while (true) {
    try {
      await runCycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (config.runOnce) break;
    await new Promise((r) => setTimeout(r, config.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
