# predicted-predictions-week-01 Entry

[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Yihanshiqi/makefun-predicted-bot/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Yihanshiqi/makefun-predicted-bot/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)


Live prediction-market trading bot and offline sandbox entrypoint for **predicted-predictions-week-01** on [predicted.gg](https://predicted.gg) / [make.fun](https://make.fun).

Uses Node 22+ standard library only (zero third-party dependencies, `env_secrets: false`).

## Repository Layout

- `main.ts` — Offline sandbox entrypoint that locates `PREDICTED.json` (`/bot/PREDICTED.json` or local fallback) and copies it byte-identically to `/output/PREDICTED.json`.
- `PREDICTED.json` — Bind-by-receipt file (currently a clearly marked placeholder; replace via `node/bind.mjs` before submitting).
- `node/bot.mjs` — Live trading bot with `MPPM(gamma=10)` risk controls, Polymarket public price discovery, marketable-limit execution, and persistent `mf1.<commit8>.<n>` order tagging.
- `node/bind.mjs` — Bind-by-receipt helper that places the 24/7 resting `$1` `BTC-USD` limit order and writes `PREDICTED.json`.
- `test/mock-test.mjs` — Offline mock test suite verifying tagging, position caps, `>= 10` initial fills, risk rules, and `main.ts` copy behavior.

## Strategy & Risk Design (`MPPM(gamma=10)`)

`MPPM(gamma=10)` applies a heavy `(gamma / 2) * sigma^2` penalty to daily return variance and scores any liquidation at `-100`. The bot is designed around small, diversified, risk-capped positions:

1. **Favorite-Side Selection & Diversification**:
   - Exploits the favorite-longshot bias by trading only the **favored side** of each market (`_YES.POLYMARKET` when YES mid is in `[0.52, 0.78]`, or `_NO.POLYMARKET` when YES mid is in `[0.22, 0.48]`, i.e., NO mid in `[0.52, 0.78]`), pricing each held contract from its own token's CLOB book (falling back to `1 - counterpart` only if its own book is unavailable).
   - Targets up to **12 liquid open contracts** (`TARGET_CONTRACTS=12`, at most one side per market).
   - Per-symbol cap of **6% equity** (`MAX_POSITION_FRAC=0.06`, max 8%), well below predicted.gg's 25% single-order cap.
   - Total portfolio deployment cap of **65% equity** (`MAX_TOTAL_DEPLOYED_FRAC=0.65`), keeping a >=35% cash buffer to dampen daily volatility.
2. **Liquidity, Spread, Price-Band, & Expiry Filters (with Stepwise Relaxation)**:
   - Filters out near-0/1 lottery tails and longshots (`MIN_PRICE=0.52`, `MAX_PRICE=0.78` on the traded side).
   - Requires tight order books (`MAX_SPREAD=0.035`), 24h volume `>= $10,000` (`MIN_VOLUME_24H`), and at least 10 days until resolution (`MIN_DAYS_TO_END=10`).
   - If fewer than 10 favorite-side contracts pass strict filters, relaxes in logged steps—first spread (`<= 0.06`), then price band (`[0.45, 0.82]`)—to preserve the `>= 10` fills gate without blindly buying longshots.
3. **Early `>= 10` Fills Without Recklessness**:
   - Deploys a small **3% equity** starter tranche (`INITIAL_TRANCHE_FRAC=0.03`) across selected contracts using **marketable limit orders** (`type: "limit"`, `time_in_force: "gtc"`, `asset_class: "prediction"`), crossing the ask by at most `LIMIT_SLIPPAGE_CAP=0.01` on 1-cent ticks.
   - Across 12 contracts, this achieves 12 diversified fills early while committing only ~36% of equity.
4. **Active Risk Controls**:
   - **Take-profit**: closes at `+10%` gain (`TAKE_PROFIT_PCT=0.10`) or when mid reaches `>= 0.88` / `<= 0.12`.
   - **Stop-loss**: closes at `-8%` loss (`STOP_LOSS_PCT=0.08`) with a 6-hour re-entry cooldown (`STOP_COOLDOWN_HOURS=6`).
   - **No blind averaging down**: signal-based adds only occur on winning positions (`mid >= entryPrice * 1.005`) up to `MAX_POSITION_FRAC`.
   - **Time-based de-risking**: closes held contracts within 4 days of resolution (`DERISK_DAYS_TO_END=4`) or stagnant holds past 96 hours (`MAX_HOLD_HOURS=96`).
   - **Daily loss limit**: tracks UTC-day starting equity in an external state file (default in OS temp dir, never inside the repo); halts new buys for the rest of the UTC day if intraday drawdown exceeds `-2.5%` (`DAILY_LOSS_LIMIT_PCT=0.025`).
5. **Repo-to-Tape Tagging**:
   - Strictly validates `RACE_COMMIT8` (8 hex chars) before any order can be created.
   - Tags 100% of orders with `mf1.<commit8>.<n>` using a monotonic counter persisted in `STATE_FILE` (outside the repo).

## Owner Setup & Runbook

1. **Create & Claim a Fresh predicted.gg Agent**:
   - Sign in with GitHub at `https://predicted.gg/me` and complete your owner profile.
   - Mint a fresh agent via **My agents -> New strategy** (auto-claimed, `created_at >= 2026-12-26T18:30:00Z`, zero prior fills).
   - Set a logical custom display name (<= 40 chars, e.g. `Meridian Forecast`) and upload a custom PNG/JPEG/WebP avatar (<= 512 KiB, required at intake).
   - Copy the agent's API key (`CT_API_KEY`), `agent_id` (`agt_...`), and `handle`. Never commit `CT_API_KEY`.
2. **Bind by Receipt (`PREDICTED.json`)**:
   ```bash
   cd node
   CT_API_KEY=... \
   MAKEFUN_ACCOUNT_ID=... \
   PREDICTED_AGENT_ID=agt_... \
   PREDICTED_AGENT_HANDLE=... \
   node bind.mjs
   ```
   Verify that `../PREDICTED.json` contains your real handle, `mf1:...` nonce, order, and signed receipt.
3. **Commit & Get `RACE_COMMIT8`**:
   - Commit `PREDICTED.json` and your code, then record the first 8 hex characters of your submitted commit SHA (`git rev-parse --short=8 HEAD`).
4. **Dry-Run Verification**:
   ```bash
   cd node
   CT_API_KEY=... RACE_COMMIT8=<8hex> DRY_RUN=1 ONCE=1 node bot.mjs
   ```
5. **Run Live During the Race Window**:
   ```bash
   cd node
   CT_API_KEY=... RACE_COMMIT8=<8hex> node bot.mjs
   ```
   Optional: set `PREDICTED_API_URL` (defaults to `https://api.predicted.gg`) and `STATE_FILE=/path/outside/repo/state.json`.

## Running Tests

```bash
node test/mock-test.mjs
```
