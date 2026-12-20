import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import https from 'node:https';
import http from 'node:http';

// Disposable local containers, synthetic content/cert only. No .env or live services.
const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'colearnia-security-nginx-'));
const name = 'colearnia-sec-' + randomUUID().slice(0, 8);
const webImage = process.env.SECURITY_NGINX_IMAGE ?? 'nginx:1.28.0-alpine';
const nodeImage = process.env.SECURITY_NODE_IMAGE ?? 'node:26.15.1-bookworm-slim';
const containers = [];
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function response(url) {
  return new Promise((yes, no) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(
      url,
      { rejectUnauthorized: false, headers: { 'X-Forwarded-For': '192.0.2.99' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          yes({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error('Synthetic Nginx request timed out')));
    req.on('error', no);
  });
}
let network = false;
try {
  mkdirSync(join(dir, 'html'));
  mkdirSync(join(dir, 'html', 'empty'));
  if (process.argv.includes('--browser'))
    cpSync(join(root, 'apps/web/dist'), join(dir, 'html'), { recursive: true });
  else writeFileSync(join(dir, 'html/index.html'), '<title>CoLearnia security fixture</title>');
  const externalScript = `window.fixtureLoaded=true; window.violations=[]; document.addEventListener('securitypolicyviolation',e=>window.violations.push({directive:e.effectiveDirective,blockedURI:e.blockedURI}));try{eval('window.evalExecuted=true')}catch{window.evalBlocked=true}`;
  writeFileSync(
    join(dir, 'html/security-probe.html'),
    `<!doctype html><meta charset="utf-8"><title>Security probe</title><script src="/security-probe.js"></script><script>window.inlineExecuted=true</script><div id="style" style="width:20px">Probe</div>`,
  );
  writeFileSync(join(dir, 'html/security-probe.js'), externalScript);
  writeFileSync(join(dir, 'html/frame-probe.html'), '<iframe src="/security-probe.html"></iframe>');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, 'privkey.pem'),
      '-out',
      join(dir, 'fullchain.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'ignore' },
  );
  // Synthetic WebSocket protocol fixture; no application authentication or media proof.
  const backend = `const http=require('http'),crypto=require('crypto');const s=http.createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(JSON.stringify({synthetic:true,ip:q.headers['x-forwarded-for']}));});s.on('upgrade',(q,s)=>{const a=crypto.createHash('sha1').update(q.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');s.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: '+a+'\\r\\n\\r\\n');s.on('error',()=>{});});s.listen(3001,'0.0.0.0');`;
  docker('network', 'create', name);
  network = true;
  containers.push(name + '-server');
  docker(
    'run',
    '-d',
    '--name',
    containers.at(-1),
    '--network',
    name,
    '--network-alias',
    'server',
    '--entrypoint',
    'node',
    nodeImage,
    '-e',
    backend,
  );
  let foreignOrigin;
  if (process.argv.includes('--browser')) {
    // Reachable second origin with no CSP: prove the test script really executes
    // before asserting that the application policy blocks that exact resource.
    writeFileSync(join(dir, 'html/foreign.js'), 'window.foreignExecuted=true');
    writeFileSync(join(dir, 'html/foreign-control.html'), '<script src="/foreign.js"></script>');
    const config = join(dir, 'foreign.conf');
    writeFileSync(config, 'server { listen 80; root /usr/share/nginx/html; }');
    containers.push(name + '-foreign');
    docker(
      'run',
      '-d',
      '--name',
      containers.at(-1),
      '--network',
      name,
      '-p',
      '127.0.0.1::80',
      '-v',
      `${config}:/etc/nginx/conf.d/default.conf:ro`,
      '-v',
      `${join(dir, 'html')}:/usr/share/nginx/html:ro`,
      webImage,
    );
    foreignOrigin = 'http://127.0.0.1:' + docker('port', containers.at(-1), '80').split(':').at(-1);
  }
  let httpOrigin;
  for (const profile of ['default', 'staging']) {
    const config = join(dir, profile + '.conf');
    copyFileSync(join(root, 'infra/nginx', profile + '.conf'), config);
    const container = name + '-' + profile;
    containers.push(container);
    const port = profile === 'default' ? 80 : 443;
    docker(
      'run',
      '-d',
      '--name',
      container,
      '--network',
      name,
      '-p',
      `127.0.0.1::${port}`,
      '-v',
      `${config}:/etc/nginx/conf.d/default.conf:ro`,
      '-v',
      `${join(dir, 'html')}:/usr/share/nginx/html:ro`,
      '-v',
      `${dir}:/etc/nginx/tls:ro`,
      webImage,
    );
    docker('exec', container, 'nginx', '-t');
    const mapped = docker('port', container, String(port)).split(':').at(-1);
    const origin = `${profile === 'default' ? 'http' : 'https'}://127.0.0.1:${mapped}`;
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        if ((await response(origin)).status === 200) {
          ready = true;
          break;
        }
      } catch {
        /* Retry bootstrap or clean only containers owned by this run. */
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(ready, `${profile} Nginx starts`);
    for (const path of ['/', '/workspaces/synthetic', '/missing.js', '/empty/', '/api/v1/probe']) {
      const r = await response(origin + path);
      assert.ok(r.headers['content-security-policy'].includes("frame-ancestors 'none'"));
      assert.match(
        r.headers['content-security-policy'],
        /(?:^|;)\s*script-src\s+'self'\s*(?:;|$)/,
        'Script policy must allow only the application origin',
      );
      assert.equal(r.headers['content-security-policy-report-only'], undefined);
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.ok(r.headers['permissions-policy'].includes('display-capture=(self)'));
      assert.ok(!r.headers.server.includes('/'), 'Nginx version hidden');
      assert.equal(
        r.headers['strict-transport-security'],
        profile === 'staging' ? 'max-age=86400' : undefined,
      );
    }
    const api = await response(origin + '/api/v1/probe');
    assert.equal(JSON.parse(api.body).synthetic, true);
    assert.ok(JSON.parse(api.body).ip);
    assert.notEqual(JSON.parse(api.body).ip, '192.0.2.99');
    assert.equal((await response(origin + '/empty/')).status, 403); // Proxy overwrites client forwarding metadata.
    if (profile === 'default') httpOrigin = origin;
    console.log(
      `${profile}: Nginx syntax, HTML/SPA/API enforcing headers and synthetic proxy passed`,
    );
  }
  if (process.argv.includes('--browser'))
    execFileSync(
      'pnpm',
      ['exec', 'vitest', 'run', '--config', 'vitest.browser-security.config.ts'],
      {
        cwd: root,
        stdio: 'inherit',
        env: {
          ...process.env,
          COLEARNIA_SECURITY_HTTP_ORIGIN: httpOrigin,
          COLEARNIA_SECURITY_FOREIGN_ORIGIN: foreignOrigin,
        },
      },
    );
} finally {
  for (const container of containers.reverse())
    try {
      docker('rm', '-f', container);
    } catch {
      /* Retry bootstrap or clean only containers owned by this run. */
    }
  if (network)
    try {
      docker('network', 'rm', name);
    } catch {
      /* Retry bootstrap or clean only containers owned by this run. */
    }
  rmSync(dir, { recursive: true, force: true });
}
