import { getAccessToken } from './xero-auth.js';
import { sleep } from './util.js';

const API = 'https://api.xero.com/api.xro/2.0/';
// Xero allows 60 calls/minute per organisation.
const MIN_INTERVAL_MS = 1100;
const MAX_ATTEMPTS = 6;

export class XeroError extends Error {
  constructor(status, method, path, details) {
    super(`Xero ${method} ${path} failed (${status}): ${details.join('; ') || 'no details'}`);
    this.status = status;
  }
}

function errorDetails(json) {
  const fromElements = (json?.Elements ?? []).flatMap((e) => (e.ValidationErrors ?? []).map((v) => v.Message));
  return [json?.Message, json?.Detail, ...fromElements].filter(Boolean);
}

/** Validation errors on one element of a batch response (summarizeErrors=false). */
export function itemErrors(item) {
  return (item?.ValidationErrors ?? []).map((v) => v.Message);
}

export function createXeroClient(tenantId) {
  let last = 0;
  async function request(method, path, body) {
    let refresh = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const wait = last + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      const res = await fetch(API + path, {
        method,
        headers: {
          Authorization: `Bearer ${await getAccessToken({ forceRefresh: refresh === 'pending' })}`,
          'Xero-tenant-id': tenantId,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after')) || 2 ** attempt;
        process.stdout.write(`  rate-limited, waiting ${retryAfter}s...\n`);
        await sleep(retryAfter * 1000);
        continue;
      }
      if (refresh === 'pending') refresh = 'done';
      if (res.status === 401 && !refresh) { refresh = 'pending'; continue; }
      const text = await res.text();
      let json = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = { Message: text.slice(0, 300) }; }
      if (!res.ok) throw new XeroError(res.status, method, path, errorDetails(json));
      return json;
    }
    throw new XeroError(429, method, path, ['gave up after repeated rate limiting']);
  }
  return {
    get: (p) => request('GET', p),
    put: (p, b) => request('PUT', p, b),
    post: (p, b) => request('POST', p, b),
    del: (p) => request('DELETE', p),
  };
}
