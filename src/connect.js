import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { authConfig, exchangeCode, listConnections } from './lib/xero-auth.js';

const TIMEOUT_MS = 10 * 60 * 1000;

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  execFile(cmd, args, () => {});
}

async function main() {
  const { clientId, redirectUri, scopes } = authConfig();
  const redirect = new URL(redirectUri);
  const state = randomUUID();
  const authUrl = `https://login.xero.com/identity/connect/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: scopes, state,
  })}`;

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, redirect.origin);
      if (url.pathname !== redirect.pathname) { res.writeHead(404).end(); return; }
      const finish = (msg, err, value) => {
        res.writeHead(err ? 400 : 200, { 'Content-Type': 'text/plain' }).end(msg);
        server.close();
        err ? reject(err) : resolve(value);
      };
      if (url.searchParams.get('state') !== state) return finish('State mismatch - try again.', new Error('OAuth state mismatch'));
      if (url.searchParams.get('error')) return finish('Xero returned an error.', new Error(url.searchParams.get('error')));
      if (!url.searchParams.get('code')) return finish('No code returned.', new Error('Xero callback had no authorisation code'));
      finish('Connected to Xero. You can close this tab.', null, url.searchParams.get('code'));
    });
    server.listen(Number(redirect.port || 80), redirect.hostname);
    setTimeout(() => { server.close(); reject(new Error('Timed out waiting for Xero sign-in')); }, TIMEOUT_MS).unref();
    process.stdout.write(`Opening Xero sign-in. Tick ALL the organisations you want to seed.\nIf no browser opens, visit:\n${authUrl}\n`);
    openBrowser(authUrl);
  });

  await exchangeCode(code);
  const conns = await listConnections();
  process.stdout.write(`\nConnected organisations (${conns.length}):\n${conns.map((c) => `  - ${c.tenantName}`).join('\n')}\n`);
}

main().catch((e) => {
  process.stderr.write(`\nERROR: ${e.message}\n`);
  process.exit(1);
});
