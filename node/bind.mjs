// Bind-by-receipt helper for predicted-options-all-week-01 (Node 22+, stdlib only).
// Auto-discovers agent_id and handle from GET /v1/account if not explicitly set,
// computes the deterministic mf1: bind nonce, places the non-filling BTC-USD $1 limit order,
// and writes ../PREDICTED.json.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');

  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (!accountId) throw new Error('Missing required environment variable: MAKEFUN_ACCOUNT_ID');

  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  let agentId = process.env.PREDICTED_AGENT_ID?.trim();
  let handle = process.env.PREDICTED_AGENT_HANDLE?.trim();

  if (!agentId || !handle) {
    const acct = await apiJson(baseUrl, apiKey, '/v1/account');
    agentId = agentId || acct.agent_id || acct.id || acct.agent?.id;
    handle = handle || acct.handle || acct.agent?.handle;
    if (!agentId || !handle) {
      throw new Error(`Could not auto-detect agent_id/handle from /v1/account (keys: ${Object.keys(acct).join(',')})`);
    }
  }

  // Verify agent profile (avatar, genesis lock) before binding
  try {
    const profile = await apiJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(handle)}`);
    const agent = profile.agent || profile;
    console.log(`Agent @${handle} (${agentId}): status=${agent.status ?? 'ok'}, created_at=${agent.created_at ?? '?'}, avatar=${agent.avatar_url ? 'set' : 'MISSING'}`);
    if (!agent.avatar_url) {
      console.warn('WARNING: agent.avatar_url is missing! Entries without a custom avatar are rejected at intake.');
    }
  } catch (e) {
    console.warn(`Could not pre-check /v1/agents/${handle}: ${e.message}`);
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
