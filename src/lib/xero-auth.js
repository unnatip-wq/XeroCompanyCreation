import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadEnv } from './util.js';

const TOKEN_URL = 'https://identity.xero.com/connect/token';
const TOKEN_FILE = path.join(ROOT, 'tokens.json');
const DEFAULT_SCOPES = 'openid profile email offline_access accounting.settings accounting.contacts accounting.invoices accounting.payments accounting.manualjournals';

export function authConfig() {
  loadEnv();
  const { XERO_CLIENT_ID: clientId, XERO_CLIENT_SECRET: clientSecret } = process.env;
  if (!clientId || !clientSecret) throw new Error('XERO_CLIENT_ID / XERO_CLIENT_SECRET missing. Copy .env.example to .env and fill them in.');
  return {
    clientId,
    clientSecret,
    redirectUri: process.env.XERO_REDIRECT_URI || 'http://localhost:5050/callback',
    scopes: process.env.XERO_SCOPES || DEFAULT_SCOPES,
  };
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = authConfig();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Xero token request failed (${res.status}): ${body.error ?? 'unknown error'}`);
  const tokens = { ...body, expires_at: Date.now() + body.expires_in * 1000 };
  // Refresh tokens rotate on every use, so the file must be rewritten each time.
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  return tokens;
}

export function exchangeCode(code) {
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: authConfig().redirectUri });
}

let cached = null;
export async function getAccessToken({ forceRefresh = false } = {}) {
  if (!cached) {
    if (!fs.existsSync(TOKEN_FILE)) throw new Error('Not connected to Xero yet. Run: npm run connect');
    cached = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  }
  if (forceRefresh || cached.expires_at - 60_000 < Date.now()) {
    cached = await tokenRequest({ grant_type: 'refresh_token', refresh_token: cached.refresh_token });
  }
  return cached.access_token;
}

export async function listConnections() {
  const res = await fetch('https://api.xero.com/connections', {
    headers: { Authorization: `Bearer ${await getAccessToken()}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Could not list Xero connections (${res.status})`);
  return res.json();
}

export async function findTenant(orgName) {
  const conns = await listConnections();
  const hit = conns.find((c) => c.tenantName?.trim().toLowerCase() === orgName.trim().toLowerCase());
  if (!hit) {
    const names = conns.map((c) => `  - ${c.tenantName}`).join('\n') || '  (none)';
    throw new Error(`Organisation "${orgName}" is not connected. Run "npm run connect" and tick it.\nConnected now:\n${names}`);
  }
  return hit;
}
