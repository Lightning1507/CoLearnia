import { expect, it } from 'vitest';
import { loadConfig } from './env.js';
const production = {
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://app.example.test',
  AUTH_TRUST_PROXY: 'true',
  SESSION_SECRET: 'synthetic-only-secret-with-at-least-32-characters',
  MONGO_URI: 'mongodb://app:synthetic@db-a:27017,db-b:27017/staging?replicaSet=rs0',
};
it('admits the private-proxy HTTPS profile with authenticated multi-host Mongo', () => {
  expect(loadConfig(production).NODE_ENV).toBe('production');
  expect(
    loadConfig({ ...production, MONGO_URI: 'mongodb+srv://app:synthetic@example.test/staging' })
      .NODE_ENV,
  ).toBe('production');
});
it.each([
  { APP_ORIGIN: 'http://app.example.test' },
  { APP_ORIGIN: 'https://app.example.test/path' },
  { APP_ORIGIN: 'https://user:password@app.example.test' },
  { APP_ORIGIN: 'https://app.example.test#token' },
  { APP_ORIGIN: 'https://app.example.test/' },
  { AUTH_TRUST_PROXY: 'false' },
  { SESSION_SECRET: '' },
  { SESSION_SECRET: 'replace-with-at-least-32-random-characters' },
  { MONGO_URI: 'mongodb://db:27017/staging' },
  { MONGO_URI: 'mongodb://app:@db:27017/staging' },
])('rejects unsafe production config without silently disabling auth: %o', (delta) => {
  expect(() => loadConfig({ ...production, ...delta })).toThrow('Invalid server configuration');
});
it('does not echo malformed URI, JSON credentials or secret values in errors', () => {
  const marker = 'DO-NOT-LOG-SYNTHETIC-SECRET';
  let message = '';
  try {
    loadConfig({
      ...production,
      MONGO_URI: marker,
      SESSION_SECRET: marker,
      SECURITY_LIMITS_JSON: `{"token":"${marker}"}`,
    });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain('SECURITY_LIMITS_JSON');
  expect(message).not.toContain(marker);
  expect(() => loadConfig({ APP_ORIGIN: 'not a url ' + marker })).toThrow('APP_ORIGIN');
});
it('validates bounded security overrides and retains development defaults', () => {
  expect(loadConfig({}).AUTH_TRUST_PROXY).toBe(false);
  expect(
    loadConfig({ SECURITY_LIMITS_JSON: '{"http":{"read":23}}' }).SECURITY_LIMITS_JSON?.http.read,
  ).toBe(23);
  for (const v of [
    '{"http":{"read":0}}',
    '{"http":{"read":60001}}',
    '{"socket":{"connectionsPerUser":0}}',
    '{"socket":{"pendingAuthPerIp":0}}',
    '{"socket":{"pendingAuthTotal":1025}}',
    '{"disable":true}',
  ])
    expect(() => loadConfig({ SECURITY_LIMITS_JSON: v })).toThrow('SECURITY_LIMITS_JSON');
});
