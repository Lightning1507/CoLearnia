import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { chromium } from './chromium.js';
const origin = process.env.COLEARNIA_SECURITY_HTTP_ORIGIN;
const foreignOrigin = process.env.COLEARNIA_SECURITY_FOREIGN_ORIGIN;
let browser: Awaited<ReturnType<typeof chromium>>;
beforeAll(async () => {
  if (!origin || !foreignOrigin) throw new Error('Run scripts/security-nginx-smoke.mjs --browser');
  browser = await chromium();
});
afterAll(async () => {
  await browser?.close();
});
it('enforces CSP while allowing app assets, inline React styles, blob images, same-origin fetch and WebSocket', async () => {
  const p = await browser.page(origin + '/security-probe.html', '');
  await vi.waitFor(async () => expect(await p.evaluate('window.fixtureLoaded')).toBe(true));
  expect(await p.evaluate('window.inlineExecuted===undefined')).toBe(true);
  expect(await p.evaluate('window.evalBlocked===true && window.evalExecuted===undefined')).toBe(
    true,
  );
  expect(
    await p.evaluate(
      "['camera','microphone','display-capture'].every(f=>document.featurePolicy.allowsFeature(f))",
    ),
  ).toBe(true);
  expect(await p.evaluate("getComputedStyle(document.querySelector('#style')).width")).toBe('20px');
  expect(await p.evaluate(`fetch('/api/v1/probe').then(r=>r.json()).then(r=>r.synthetic)`)).toBe(
    true,
  );
  expect(
    await p.evaluate(
      `new Promise(resolve=>{const ws=new WebSocket(location.origin.replace('http','ws')+'/socket.io/');ws.onopen=()=>{resolve(true);ws.close()};ws.onerror=()=>resolve(false);})`,
    ),
  ).toBe(true);
  expect(
    await p.evaluate(
      `new Promise(resolve=>{const i=new Image();i.onload=()=>resolve(true);i.onerror=()=>resolve(false);i.src=URL.createObjectURL(new Blob([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII='),c=>c.charCodeAt(0))],{type:'image/png'}));document.body.append(i)})`,
    ),
  ).toBe(true);
  const control = await browser.page(foreignOrigin + '/foreign-control.html', '');
  await vi.waitFor(async () => expect(await control.evaluate('window.foreignExecuted')).toBe(true));
  const foreignScript = foreignOrigin + '/foreign.js';
  expect(
    await p.evaluate(
      `new Promise(resolve=>{const s=document.createElement('script');s.src=${JSON.stringify(foreignScript)};s.onerror=()=>resolve('blocked');s.onload=()=>resolve('loaded');document.body.append(s);})`,
    ),
  ).toBe('blocked');
  await vi.waitFor(async () =>
    expect(
      await p.evaluate(
        `window.violations.some(v=>v.directive==='script-src-elem' && v.blockedURI===${JSON.stringify(foreignScript)})`,
      ),
    ).toBe(true),
  );
  expect(await p.evaluate('window.foreignExecuted===undefined')).toBe(true);
  const frame = await browser.page(origin + '/frame-probe.html', '');
  await vi.waitFor(async () =>
    expect(await frame.evaluate(`Boolean(document.querySelector('iframe'))`)).toBe(true),
  );
  await vi.waitFor(async () =>
    expect(
      await frame.evaluate(
        `(()=>{try{return !document.querySelector('iframe').contentDocument}catch{return true}})()`,
      ),
    ).toBe(true),
  );
  expect(
    await p.evaluate(
      `new Promise(resolve=>{const c=document.createElement('canvas');c.width=16;c.height=16;const stream=c.captureStream(10),chunks=[],recorder=new MediaRecorder(stream);recorder.ondataavailable=e=>chunks.push(e.data);recorder.onstop=()=>{stream.getTracks().forEach(t=>t.stop());const v=document.createElement('video');v.onloadedmetadata=()=>resolve(v.videoWidth===16);v.onerror=()=>resolve(false);v.src=URL.createObjectURL(new Blob(chunks,{type:recorder.mimeType}));document.body.append(v)};recorder.start();c.getContext('2d').fillRect(0,0,16,16);setTimeout(()=>recorder.stop(),300)})`,
    ),
  ).toBe(true);
  for (const width of [1360, 390])
    for (const theme of ['light', 'dark']) {
      const app = await browser.page(
        origin + '/workspaces/synthetic',
        '',
        `localStorage.setItem('colearnia.workspace.theme','${theme}')`,
      );
      await app.viewport(width, 844);
      await vi.waitFor(async () =>
        expect(await app.evaluate(`document.querySelector('#root').childElementCount>0`)).toBe(
          true,
        ),
      );
    }
});
