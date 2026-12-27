# AGENT.md

- Competition: `predicted-predictions-week-01` (`asset_class: "prediction"`, `MPPM(gamma=10)`).
- Sandbox entrypoint: `main.ts` (Node 22+, stdlib only, offline, copies `PREDICTED.json` to `/output/PREDICTED.json`).
- Live bot: `node/bot.mjs` (Node 22+, stdlib only, requires `CT_API_KEY` and `RACE_COMMIT8`, supports `DRY_RUN=1` and `ONCE=1`).
- Never commit API keys, secrets, or state files into this repository.
- Run `node test/mock-test.mjs` after any change to `main.ts` or `node/bot.mjs`.
