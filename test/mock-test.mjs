// Offline mock test suite for predicted-predictions-week-01 entry (Node 22+, stdlib only).
// Stubs predicted.gg API and Polymarket Gamma/CLOB endpoints to verify:
//  - client_order_id tagging format (mf1.<commit8>.<n>) and refusal without valid RACE_COMMIT8
//  - liquidity, spread, price-band, and expiry filters
//  - per-symbol and total deployed position caps
//  - >= 10 intended fills in DRY_RUN initial deployment with zero POST /v1/orders calls
//  - take-profit, stop-loss + cooldown, no blind averaging down, expiry de-risking, daily loss limit
//  - main.ts byte-identical PREDICTED.json copy behavior
//  - bind.mjs deterministic nonce format

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeBindNonce } from '../node/bind.mjs';
import {
  ASSET_CLASS,
  TIME_IN_FORCE,
  buildMarketableLimitOrder,
  contractSymbol,
  createState,
  evaluateAction,
  formatClientOrderId,
  loadConfig,
  runCycle,
  selectContractsWithRelaxation,
} from '../node/bot.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;
const DAY_MS = 86_400_000;

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(data);
    },
    async json() {
      return data;
    },
  };
}

function buildMockMarketFixture(now) {
  const markets = [];
  const books = [];
  const instruments = [];

  // 12 healthy, liquid, tight-spread markets ending in 25 days:
  // - i = 1..6: YES is the longshot (YES mid in [0.25, 0.45]), so NO is favored (NO mid in [0.55, 0.75])
  // - i = 7..12: YES is favored (YES mid in [0.55, 0.75]), so NO is the longshot (NO mid in [0.25, 0.45])
  for (let i = 1; i <= 12; i++) {
    const slug = `macro-event-alpha-${i}`;
    const yesToken = `tok_yes_${i}`;
    const noToken = `tok_no_${i}`;
    const yesSymbol = contractSymbol(slug, 'YES', yesToken);
    const noSymbol = contractSymbol(slug, 'NO', noToken);
    const yesMid = i <= 6 ? Number((0.25 + (i - 1) * 0.04).toFixed(2)) : Number((0.55 + (i - 7) * 0.04).toFixed(2));
    const yesBid = Number((yesMid - 0.01).toFixed(2));
    const yesAsk = Number((yesMid + 0.01).toFixed(2));
    const noBid = Number((1 - yesAsk).toFixed(2));
    const noAsk = Number((1 - yesBid).toFixed(2));

    markets.push({
      slug,
      clobTokenIds: JSON.stringify([yesToken, noToken]),
      volume24hr: 50_000 + i * 5_000,
      endDate: new Date(now + 25 * DAY_MS).toISOString(),
    });
    books.push({
      asset_id: yesToken,
      bids: [{ price: String(yesBid), size: '500' }],
      asks: [{ price: String(yesAsk), size: '500' }],
    });
    // Omit direct NO book on i === 1 to also verify 1 - YES fallback when NO book is unavailable
    if (i !== 1) {
      books.push({
        asset_id: noToken,
        bids: [{ price: String(noBid), size: '500' }],
        asks: [{ price: String(noAsk), size: '500' }],
      });
    }
    instruments.push(
      { symbol: yesSymbol, tradable: true, close_only: false },
      { symbol: noSymbol, tradable: true, close_only: false },
    );
  }

  // 5 markets that MUST be filtered out (both YES and NO sides listed):
  const badCases = [
    { slug: 'lottery-tail-low', bid: 0.04, ask: 0.06, vol: 100_000, days: 30 }, // near 0/1 tail
    { slug: 'lottery-tail-high', bid: 0.92, ask: 0.94, vol: 100_000, days: 30 }, // near 0/1 tail
    { slug: 'wide-spread-market', bid: 0.58, ask: 0.68, vol: 100_000, days: 30 }, // spread 0.10 > 0.035
    { slug: 'expiring-tomorrow', bid: 0.60, ask: 0.62, vol: 100_000, days: 2 }, // ends too soon
    { slug: 'illiquid-market', bid: 0.60, ask: 0.62, vol: 500, days: 30 }, // volume < 10,000
  ];

  for (const [idx, bc] of badCases.entries()) {
    const yesToken = `tok_bad_${idx}`;
    const noToken = `tok_bad_no_${idx}`;
    const yesSymbol = contractSymbol(bc.slug, 'YES', yesToken);
    const noSymbol = contractSymbol(bc.slug, 'NO', noToken);
    markets.push({
      slug: bc.slug,
      clobTokenIds: JSON.stringify([yesToken, noToken]),
      volume24hr: bc.vol,
      endDate: new Date(now + bc.days * DAY_MS).toISOString(),
    });
    books.push(
      {
        asset_id: yesToken,
        bids: [{ price: String(bc.bid), size: '200' }],
        asks: [{ price: String(bc.ask), size: '200' }],
      },
      {
        asset_id: noToken,
        bids: [{ price: String(Number((1 - bc.ask).toFixed(2))), size: '200' }],
        asks: [{ price: String(Number((1 - bc.bid).toFixed(2))), size: '200' }],
      },
    );
    instruments.push(
      { symbol: yesSymbol, tradable: true, close_only: false },
      { symbol: noSymbol, tradable: true, close_only: false },
    );
  }

  return { markets, books, instruments };
}

async function runTests() {
  const workDir = mkdtempSync(join(tmpdir(), 'predicted-mock-test-'));
  let passed = 0;

  const test = async (name, fn) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  try {
    await test('Refuses config and order creation without valid RACE_COMMIT8', async () => {
      assert.throws(() => loadConfig({ CT_API_KEY: 'test-key' }), /RACE_COMMIT8/);
      assert.throws(() => loadConfig({ CT_API_KEY: 'test-key', RACE_COMMIT8: '1234' }), /RACE_COMMIT8/);
      assert.throws(() => loadConfig({ CT_API_KEY: 'test-key', RACE_COMMIT8: 'zzzzzzzz' }), /RACE_COMMIT8/);
      assert.throws(() => formatClientOrderId('bad', 1), /RACE_COMMIT8/);
    });

    await test('Tagging format and bind nonce determinism', async () => {
      const id = formatClientOrderId('A1b2C3d4', 42);
      assert.equal(id, 'mf1.a1b2c3d4.42');
      assert.match(id, TAG_RE);

      const nonce = computeBindNonce('predicted-predictions-week-01', 'acct_123', 'agt_456');
      assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
      assert.equal(nonce.length, 44);
    });

    await test('DRY_RUN initial deployment: >=10 intended fills, filters, caps, zero POSTs', async () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      const equity = 10_000;
      const fixture = buildMockMarketFixture(now);
      let postOrderCalls = 0;

      const stubFetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/v1/account')) return jsonResponse({ equity: String(equity) });
        if (u.endsWith('/v1/positions')) return jsonResponse({ items: [] });
        if (u.includes('/v1/instruments')) return jsonResponse({ items: fixture.instruments, has_more: false });
        if (u.includes('gamma-api.polymarket.com')) return jsonResponse(fixture.markets);
        if (u.includes('clob.polymarket.com/books')) return jsonResponse(fixture.books);
        if (u.endsWith('/v1/orders') && init.method === 'POST') {
          postOrderCalls += 1;
          return jsonResponse({ order: { id: 'ord_1', status: 'accepted' }, receipt: { order_id: 'ord_1' } });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      };

      const stateFile = join(workDir, 'state-dry.json');
      const config = loadConfig({
        CT_API_KEY: 'dummy-key',
        RACE_COMMIT8: 'deadbeef',
        DRY_RUN: '1',
        ONCE: '1',
        STATE_FILE: stateFile,
        START_SEQ: '1000',
      });
      const state = createState(config, stubFetch);
      const report = await runCycle(state, now);

      assert.equal(postOrderCalls, 0, 'DRY_RUN must never POST /v1/orders');
      assert.ok(report.intendedOrders.length >= 10, `Expected >=10 intended fills, got ${report.intendedOrders.length}`);
      assert.equal(report.intendedOrders.length, 12, 'Should select all 12 valid contracts and filter out all 5 bad ones');

      let totalNotional = 0;
      let prevSeq = 0;
      const seenSymbols = new Set();

      for (const { order, mid } of report.intendedOrders) {
        assert.match(order.client_order_id, TAG_RE);
        assert.ok(order.client_order_id.startsWith('mf1.deadbeef.'));
        const seq = Number(order.client_order_id.split('.')[2]);
        assert.ok(seq > prevSeq, 'Sequence numbers must strictly increase');
        prevSeq = seq;

        assert.equal(order.asset_class, ASSET_CLASS);
        assert.equal(order.time_in_force, TIME_IN_FORCE);
        assert.equal(order.type, 'limit');
        assert.equal(order.side, 'buy');
        assert.ok(mid >= 0.52 && mid <= 0.78, `Must only buy favored side in [0.52, 0.78], got ${order.symbol} @ ${mid}`);
        assert.ok(!order.symbol.includes('LOTTERY') && !order.symbol.includes('WIDE') && !order.symbol.includes('EXPIRING') && !order.symbol.includes('ILLIQUID'));
        assert.ok(!seenSymbols.has(order.symbol), 'Should diversify across distinct symbols');
        seenSymbols.add(order.symbol);

        const notional = Number(order.qty) * Number(order.limit_price);
        assert.ok(notional <= equity * config.maxPosFrac + 1, `Order notional ${notional} exceeded per-symbol cap`);
        totalNotional += notional;
      }

      // Verify NO-side pick for longshot YES markets (1..6) and YES-side pick for favored YES markets (7..12)
      for (let i = 1; i <= 6; i++) {
        assert.ok(seenSymbols.has(`MACRO_EVENT_ALPHA_${i}_NO.POLYMARKET`), `Expected NO pick for longshot YES market ${i}`);
        assert.ok(!seenSymbols.has(`MACRO_EVENT_ALPHA_${i}_YES.POLYMARKET`), `Must not buy longshot YES side for market ${i}`);
      }
      for (let i = 7; i <= 12; i++) {
        assert.ok(seenSymbols.has(`MACRO_EVENT_ALPHA_${i}_YES.POLYMARKET`), `Expected YES pick for favored YES market ${i}`);
        assert.ok(!seenSymbols.has(`MACRO_EVENT_ALPHA_${i}_NO.POLYMARKET`), `Must not buy longshot NO side for market ${i}`);
      }

      assert.ok(
        totalNotional <= equity * config.maxTotalDeployedFrac + 5,
        `Total deployed ${totalNotional} exceeded cap ${equity * config.maxTotalDeployedFrac}`,
      );

      // Verify state persistence across restart keeps seq monotonic
      const reloaded = createState(config, stubFetch);
      assert.equal(reloaded.persisted.seq, prevSeq);
    });

    await test('Stepwise relaxation (spread, then price band [0.45,0.82]) preserves >=10 fills gate', async () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      const markets = [];
      const books = [];
      const instruments = [];

      // 5 strict favorite-side contracts (spread 0.02, mid 0.60)
      for (let i = 1; i <= 5; i++) {
        const slug = `strict-fav-${i}`;
        const yesToken = `tok_strict_y_${i}`;
        const noToken = `tok_strict_n_${i}`;
        markets.push({
          slug,
          clobTokenIds: JSON.stringify([yesToken, noToken]),
          volume24hr: 80_000,
          endDate: new Date(now + 25 * DAY_MS).toISOString(),
        });
        books.push(
          { asset_id: yesToken, bids: [{ price: '0.59', size: '500' }], asks: [{ price: '0.61', size: '500' }] },
          { asset_id: noToken, bids: [{ price: '0.39', size: '500' }], asks: [{ price: '0.41', size: '500' }] },
        );
        instruments.push(
          { symbol: contractSymbol(slug, 'YES', yesToken), tradable: true, close_only: false },
          { symbol: contractSymbol(slug, 'NO', noToken), tradable: true, close_only: false },
        );
      }

      // 3 wider-spread favorite-side contracts (spread 0.05 <= 0.06, mid 0.62) -> pass step 1
      for (let i = 1; i <= 3; i++) {
        const slug = `relaxed-spread-${i}`;
        const yesToken = `tok_rspread_y_${i}`;
        const noToken = `tok_rspread_n_${i}`;
        markets.push({
          slug,
          clobTokenIds: JSON.stringify([yesToken, noToken]),
          volume24hr: 70_000,
          endDate: new Date(now + 25 * DAY_MS).toISOString(),
        });
        books.push(
          { asset_id: yesToken, bids: [{ price: '0.35', size: '500' }], asks: [{ price: '0.40', size: '500' }] },
          { asset_id: noToken, bids: [{ price: '0.60', size: '500' }], asks: [{ price: '0.65', size: '500' }] },
        );
        instruments.push(
          { symbol: contractSymbol(slug, 'YES', yesToken), tradable: true, close_only: false },
          { symbol: contractSymbol(slug, 'NO', noToken), tradable: true, close_only: false },
        );
      }

      // 3 price-band relaxed contracts (mid 0.80 in [0.45, 0.82], spread 0.02) -> pass step 2
      for (let i = 1; i <= 3; i++) {
        const slug = `relaxed-band-${i}`;
        const yesToken = `tok_rband_y_${i}`;
        const noToken = `tok_rband_n_${i}`;
        markets.push({
          slug,
          clobTokenIds: JSON.stringify([yesToken, noToken]),
          volume24hr: 60_000,
          endDate: new Date(now + 25 * DAY_MS).toISOString(),
        });
        books.push(
          { asset_id: yesToken, bids: [{ price: '0.79', size: '500' }], asks: [{ price: '0.81', size: '500' }] },
          { asset_id: noToken, bids: [{ price: '0.19', size: '500' }], asks: [{ price: '0.21', size: '500' }] },
        );
        instruments.push(
          { symbol: contractSymbol(slug, 'YES', yesToken), tradable: true, close_only: false },
          { symbol: contractSymbol(slug, 'NO', noToken), tradable: true, close_only: false },
        );
      }

      const stubFetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/v1/account')) return jsonResponse({ equity: '10000' });
        if (u.endsWith('/v1/positions')) return jsonResponse({ items: [] });
        if (u.includes('/v1/instruments')) return jsonResponse({ items: instruments, has_more: false });
        if (u.includes('gamma-api.polymarket.com')) return jsonResponse(markets);
        if (u.includes('clob.polymarket.com/books')) return jsonResponse(books);
        throw new Error(`Unexpected fetch URL: ${u}`);
      };

      const config = loadConfig({
        CT_API_KEY: 'dummy-key',
        RACE_COMMIT8: 'deadbeef',
        DRY_RUN: '1',
        ONCE: '1',
        STATE_FILE: join(workDir, 'state-relax.json'),
      });
      const state = createState(config, stubFetch);
      const report = await runCycle(state, now);

      assert.equal(report.intendedOrders.length, 11, 'Relaxation should yield all 11 valid contracts (>=10)');
      assert.equal(state.activeFilter.maxSpread, 0.06);
      assert.equal(state.activeFilter.minPrice, 0.45);
      assert.equal(state.activeFilter.maxPrice, 0.82);

      // Ensure no longshot sides were bought (e.g. 0.20 NO or 0.375 YES)
      for (const { order, mid } of report.intendedOrders) {
        assert.ok(mid >= 0.45 && mid <= 0.82, `Relaxed order ${order.symbol} mid ${mid} outside [0.45, 0.82]`);
      }

      // Also verify direct helper returns step-1 ('spread') when spread relaxation alone reaches >=10
      const step1Contracts = [];
      const step1Books = new Map();
      for (let i = 1; i <= 10; i++) {
        const spread = i <= 6 ? 0.02 : 0.05;
        const tok = `t_${i}`;
        step1Contracts.push({ symbol: `M${i}_YES.POLYMARKET`, slug: `m${i}`, side: 'YES', token: tok, volume: 50_000, endsAt: now + 20 * DAY_MS });
        step1Books.set(tok, { bid: 0.60 - spread / 2, ask: 0.60 + spread / 2, mid: 0.60, spread });
      }
      const res1 = selectContractsWithRelaxation(step1Contracts, step1Books, config, now);
      assert.equal(res1.relaxation, 'spread');
      assert.equal(res1.picks.length, 10);
    });

    await test('Risk controls: take-profit, stop-loss, no averaging down, expiry de-risk, daily loss limit', async () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      const config = loadConfig({ CT_API_KEY: 'dummy', RACE_COMMIT8: 'cafebabe' });
      const equity = 10_000;

      // 1. Stop-loss triggers close + cooldown
      const sl = evaluateAction({
        symbol: 'TEST_YES.POLYMARKET',
        pos: { qty: 500, qtyText: '500', avgEntryPrice: 0.50 },
        book: { bid: 0.44, ask: 0.46, mid: 0.45, spread: 0.02 },
        signal: 0,
        equity,
        deployedNotional: 225,
        entryRecord: { entryPrice: 0.50, enteredAt: now - 3_600_000 },
        cooldownUntil: 0,
        endsAt: now + 20 * DAY_MS,
        dailyLossTripped: false,
        config,
        now,
      });
      assert.equal(sl.action, 'close');
      assert.equal(sl.setCooldown, true);

      // 2. Take-profit triggers close
      const tp = evaluateAction({
        symbol: 'TEST_YES.POLYMARKET',
        pos: { qty: 500, qtyText: '500', avgEntryPrice: 0.50 },
        book: { bid: 0.55, ask: 0.57, mid: 0.56, spread: 0.02 },
        signal: 1,
        equity,
        deployedNotional: 280,
        entryRecord: { entryPrice: 0.50, enteredAt: now - 3_600_000 },
        cooldownUntil: 0,
        endsAt: now + 20 * DAY_MS,
        dailyLossTripped: false,
        config,
        now,
      });
      assert.equal(tp.action, 'close');

      // 3. No averaging down blindly (mid < entryPrice even when signal === 1)
      const noAvgDown = evaluateAction({
        symbol: 'TEST_YES.POLYMARKET',
        pos: { qty: 500, qtyText: '500', avgEntryPrice: 0.50 },
        book: { bid: 0.47, ask: 0.49, mid: 0.48, spread: 0.02 },
        signal: 1,
        equity,
        deployedNotional: 240,
        entryRecord: { entryPrice: 0.50, enteredAt: now - 3_600_000 },
        cooldownUntil: 0,
        endsAt: now + 20 * DAY_MS,
        dailyLossTripped: false,
        config,
        now,
      });
      assert.equal(noAvgDown.action, 'hold');

      // 4. Adding to winners is allowed up to maxPosFrac
      const addWinner = evaluateAction({
        symbol: 'TEST_YES.POLYMARKET',
        pos: { qty: 500, qtyText: '500', avgEntryPrice: 0.50 },
        book: { bid: 0.51, ask: 0.53, mid: 0.52, spread: 0.02 },
        signal: 1,
        equity,
        deployedNotional: 260,
        entryRecord: { entryPrice: 0.50, enteredAt: now - 3_600_000 },
        cooldownUntil: 0,
        endsAt: now + 20 * DAY_MS,
        dailyLossTripped: false,
        config,
        now,
      });
      assert.equal(addWinner.action, 'buy');
      assert.ok(addWinner.notional + 260 <= equity * config.maxPosFrac + 1e-6);

      // 5. Expiry de-risking (< 4 days left)
      const exp = evaluateAction({
        symbol: 'TEST_YES.POLYMARKET',
        pos: { qty: 500, qtyText: '500', avgEntryPrice: 0.50 },
        book: { bid: 0.50, ask: 0.52, mid: 0.51, spread: 0.02 },
        signal: 0,
        equity,
        deployedNotional: 255,
        entryRecord: { entryPrice: 0.50, enteredAt: now - 3_600_000 },
        cooldownUntil: 0,
        endsAt: now + 2 * DAY_MS,
        dailyLossTripped: false,
        config,
        now,
      });
      assert.equal(exp.action, 'close');

      // 6. Daily loss limit halts new buys
      const halted = evaluateAction({
        symbol: 'NEW_YES.POLYMARKET',
        pos: { qty: 0, qtyText: '0', avgEntryPrice: 0 },
        book: { bid: 0.49, ask: 0.51, mid: 0.50, spread: 0.02 },
        signal: 1,
        equity,
        deployedNotional: 0,
        entryRecord: null,
        cooldownUntil: 0,
        endsAt: now + 20 * DAY_MS,
        dailyLossTripped: true,
        config,
        now,
      });
      assert.equal(halted.action, 'hold');
      assert.equal(halted.reason, 'daily_loss_halt');

      // 7. Marketable limit order crossing check
      const buyOrder = buildMarketableLimitOrder({
        commit8: 'cafebabe',
        seq: 7,
        symbol: 'TEST_YES.POLYMARKET',
        side: 'buy',
        qty: 100.456,
        book: { bid: 0.49, ask: 0.51, mid: 0.50, spread: 0.02 },
        slippageCap: 0.01,
      });
      assert.equal(buyOrder.limit_price, '0.52');
      assert.equal(buyOrder.qty, '100.45');
    });

    await test('Live mode respects cash cap and prevents duplicate orders within order cooldown', async () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      const fixture = buildMockMarketFixture(now);
      const posted = [];

      const stubFetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/v1/account')) return jsonResponse({ equity: '10000', cash: '1000' });
        if (u.endsWith('/v1/positions')) return jsonResponse({ items: [] });
        if (u.includes('/v1/instruments')) return jsonResponse({ items: fixture.instruments, has_more: false });
        if (u.includes('gamma-api.polymarket.com')) return jsonResponse(fixture.markets);
        if (u.includes('clob.polymarket.com/books')) return jsonResponse(fixture.books);
        if (u.endsWith('/v1/orders') && init.method === 'POST') {
          const body = JSON.parse(init.body);
          posted.push(body);
          return jsonResponse({
            order: { id: `ord_${posted.length}`, status: 'accepted' },
            receipt: { order_id: `ord_${posted.length}` },
          });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      };

      const stateFile = join(workDir, 'state-live.json');
      const config = loadConfig({
        CT_API_KEY: 'dummy-key',
        RACE_COMMIT8: '1234abcd',
        DRY_RUN: '0',
        ONCE: '1',
        STATE_FILE: stateFile,
      });
      const state = createState(config, stubFetch);
      const first = await runCycle(state, now);

      assert.ok(first.submittedOrders.length > 0 && first.submittedOrders.length <= 4, 'Cash cap ($1000) should limit buys');
      const totalSpent = posted.reduce((acc, o) => acc + Number(o.qty) * Number(o.limit_price), 0);
      assert.ok(totalSpent <= 1000, `Total spent ${totalSpent} exceeded available cash 1000`);

      // Running a second cycle 60s later must not re-buy symbols still inside 300s order cooldown
      const beforeCount = posted.length;
      const postedSymbolsBefore = new Set(posted.map((o) => o.symbol));
      await runCycle(state, now + 60_000);
      const newOrders = posted.slice(beforeCount);
      for (const o of newOrders) {
        assert.ok(!postedSymbolsBefore.has(o.symbol), `Duplicate order placed for ${o.symbol} within cooldown`);
      }
    });

    await test('main.ts copies PREDICTED.json byte-identically (env dir and cwd fallback)', async () => {
      const outDir1 = join(workDir, 'out1');
      const outDir2 = join(workDir, 'out2');
      const expected = readFileSync(join(REPO_ROOT, 'PREDICTED.json'));

      // Explicit MAKEFUN_BOT_DIR
      execFileSync(process.execPath, [join(REPO_ROOT, 'main.ts')], {
        env: { ...process.env, MAKEFUN_BOT_DIR: REPO_ROOT, MAKEFUN_OUTPUT_DIR: outDir1 },
      });
      assert.deepEqual(readFileSync(join(outDir1, 'PREDICTED.json')), expected);

      // Fallback without MAKEFUN_BOT_DIR (uses scriptDir / cwd)
      const cleanEnv = { ...process.env, MAKEFUN_OUTPUT_DIR: outDir2 };
      delete cleanEnv.MAKEFUN_BOT_DIR;
      execFileSync(process.execPath, [join(REPO_ROOT, 'main.ts')], {
        cwd: REPO_ROOT,
        env: cleanEnv,
      });
      assert.deepEqual(readFileSync(join(outDir2, 'PREDICTED.json')), expected);

      // Also verify PREDICTED.json is valid JSON with obvious placeholder strings
      const parsed = JSON.parse(expected.toString('utf8'));
      assert.ok(parsed.handle.includes('PLACEHOLDER'));
      assert.ok(parsed.receipt.signature.includes('PLACEHOLDER'));
    });

    console.log(`\nAll ${passed} mock tests passed.`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
