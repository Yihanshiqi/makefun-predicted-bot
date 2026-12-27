// Bind-by-receipt helper for predicted-predictions-week-01 (Node 22+, stdlib only).
// Computes the deterministic mf1:<base32> bind nonce, places a far-below-touch
// resting limit buy on BTC-USD ($1 limit, qty 0.0001, GTC), and writes PREDICTED.json
// at the repository root. Never fills, so out_of_class_fills remains 0.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeLowerBase32(buffer) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of buffer) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += BASE32[(acc << (5 - bits)) & 0x1f];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const hash = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(hash).slice(0, 40)}`;
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function postOrder(baseUrl, apiKey, body) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/orders`;
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

async function main() {
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  const apiKey = requireEnv('CT_API_KEY');
  const accountId = requireEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requireEnv('PREDICTED_AGENT_ID');
  const handle = requireEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(scriptDir, '../PREDICTED.json'));

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: process.env.BIND_SYMBOL?.trim() || 'BTC-USD',
    asset_class: process.env.BIND_ASSET_CLASS?.trim() || 'crypto',
    side: 'buy',
    type: 'limit',
    qty: process.env.BIND_QTY?.trim() || '0.0001',
    limit_price: process.env.BIND_LIMIT_PRICE?.trim() || '1',
    time_in_force: process.env.BIND_TIME_IN_FORCE?.trim() || 'gtc',
  };

  const accepted = await postOrder(baseUrl, apiKey, orderRequest);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected response from POST /v1/orders: missing order or receipt');
  }

  const record = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(`Saved bind receipt for @${handle} (${nonce}, order=${accepted.receipt.order_id}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
