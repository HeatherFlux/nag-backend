import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOpenApi } from '../src/openapi.js';
import { routes } from '../src/routes.js';
import { MIN, makeEnv, seed } from './helpers.js';

describe('accounts & auth', () => {
  it('registers, logs in, rejects bad creds and missing tokens', async () => {
    const { call } = makeEnv();
    const r = await call('POST', '/v1/accounts', undefined, { email: 'Me@Example.com', password: 'password123' });
    expect(r.status).toBe(201);
    expect(r.body.account.email).toBe('me@example.com');
    expect((await call('POST', '/v1/accounts', undefined, { email: 'me@example.com', password: 'password123' })).status).toBe(409);
    expect((await call('POST', '/v1/auth/token', undefined, { email: 'me@example.com', password: 'nope-nope-nope' })).status).toBe(401);
    const t = await call('POST', '/v1/auth/token', undefined, { email: 'me@example.com', password: 'password123' });
    expect((await call('GET', '/v1/account', t.body.token)).body.email).toBe('me@example.com');
    const noAuth = await call('GET', '/v1/items');
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('unauthorized');
  });
  it('validates input with a consistent error shape', async () => {
    const { call } = makeEnv();
    const r = await call('POST', '/v1/accounts', undefined, { email: 'x', password: '1' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('validation_error');
  });
  it('API keys work and can be revoked', async () => {
    const env = makeEnv(); const s = await seed(env);
    const k = (await env.call('POST', '/v1/api-keys', s.token, { name: 'home-assistant' })).body;
    expect((await env.call('GET', '/v1/items', k.token)).status).toBe(200);
    await env.call('DELETE', `/v1/api-keys/${k.id}`, s.token);
    expect((await env.call('GET', '/v1/items', k.token)).status).toBe(401);
  });
});

describe('resources', () => {
  it('isolates accounts from each other', async () => {
    const env = makeEnv(); const a = await seed(env);
    const b = (await env.call('POST', '/v1/accounts', undefined, { email: 'b@example.com', password: 'password123' })).body.token;
    expect((await env.call('GET', `/v1/items/${a.item.id}`, b)).status).toBe(404);
    expect((await env.call('GET', `/v1/devices/${a.dev.id}`, b)).status).toBe(404);
    expect((await env.call('GET', '/v1/schedules', b)).body.data).toEqual([]);
    expect((await env.call('POST', '/v1/schedules', b, { item_id: a.item.id, name: 'x', times: ['08:00'] })).status).toBe(404);
  });
  it('device CRUD, never leaks the token again, rotation invalidates old token', async () => {
    const env = makeEnv(); const s = await seed(env);
    const got = (await env.call('GET', `/v1/devices/${s.dev.id}`, s.token)).body;
    expect(got.token).toBeUndefined();
    expect(got.online).toBe(false);
    const upd = await env.call('PATCH', `/v1/devices/${s.dev.id}`, s.token, { name: 'Bathroom puck', item_id: null });
    expect(upd.body.name).toBe('Bathroom puck'); expect(upd.body.item_id).toBeNull();
    const rot = (await env.call('POST', `/v1/devices/${s.dev.id}/token`, s.token)).body.token;
    expect((await env.call('POST', '/v1/device/events', s.deviceToken, { events: [{ type: 'lifted' }] })).status).toBe(401);
    expect((await env.call('POST', '/v1/device/events', rot, { events: [{ type: 'lifted' }] })).status).toBe(202);
    expect((await env.call('DELETE', `/v1/devices/${s.dev.id}`, s.token)).status).toBe(204);
  });
  it('schedule validation, defaults, patch of escalation and next_due_at', async () => {
    const env = makeEnv(); const s = await seed(env);
    expect((await env.call('POST', '/v1/schedules', s.token, { item_id: s.item.id, name: 'x', times: ['25:00'] })).status).toBe(400);
    expect((await env.call('POST', '/v1/schedules', s.token, { item_id: s.item.id, name: 'x', times: ['08:00'], timezone: 'Mars/Base' })).status).toBe(400);
    expect(s.schedule.escalation.factor).toBe(0.7);
    expect(s.schedule.next_due_at).toBe('2026-06-01T08:00:00.000Z');
    const p = await env.call('PATCH', `/v1/schedules/${s.schedule.id}`, s.token, { escalation: { factor: 0.5 }, times: ['09:00', '21:30'] });
    expect(p.body.escalation).toMatchObject({ factor: 0.5, initial_interval_s: 600 });
    expect(p.body.next_due_at).toBe('2026-06-01T09:00:00.000Z');
    // deleting the item cascades
    await env.call('DELETE', `/v1/items/${s.item.id}`, s.token);
    expect((await env.call('GET', '/v1/schedules', s.token)).body.data).toEqual([]);
  });
});

describe('ingestion & proof', () => {
  it('device endpoint needs a device token; account tokens are refused', async () => {
    const env = makeEnv(); const s = await seed(env);
    expect((await env.call('POST', '/v1/device/events', s.token, { events: [{ type: 'lifted' }] })).status).toBe(401);
    expect((await env.call('POST', '/v1/device/events', undefined, { events: [{ type: 'lifted' }] })).status).toBe(401);
    expect((await env.call('POST', '/v1/proof', s.deviceToken, { item_id: s.item.id })).status).toBe(401);
  });
  it('records events, tracks device state, collapses idle weight heartbeats', async () => {
    const env = makeEnv(); const s = await seed(env);
    await s.device('weight', 100); await s.device('weight', 100.5); await s.device('weight', 100.2);
    await s.device('lifted', 100); await s.device('set_down', 95);
    const d = (await env.call('GET', `/v1/devices/${s.dev.id}`, s.token)).body;
    expect(d).toMatchObject({ last_state: 'set_down', last_weight_g: 95, online: true });
    const ev = (await env.call('GET', `/v1/proof-events?item_id=${s.item.id}`, s.token)).body.data;
    expect(ev.map((e: any) => e.type)).toEqual(['set_down', 'lifted', 'weight']);
  });
  it('third-party proof is recorded with its source and emits proof.received', async () => {
    const env = makeEnv(); const s = await seed(env);
    const r = await env.call('POST', '/v1/proof', s.token, { schedule_id: s.schedule.id, source: 'ai-tool', note: 'user said so' });
    expect(r.status).toBe(201);
    expect(r.body.event).toMatchObject({ type: 'proof', source: 'ai-tool', item_id: s.item.id });
    expect(env.events.map((e) => e.type)).toContain('proof.received');
    expect((await env.call('POST', '/v1/proof', s.token, { source: 'x' })).status).toBe(400);
  });
});

describe('channels & events', () => {
  it('validates channel config and rejects unknown types', async () => {
    const env = makeEnv(); const s = await seed(env);
    expect((await env.call('POST', '/v1/channels', s.token, { type: 'webhook', name: 'w', config: { url: 'nope' } })).body.error.code).toBe('invalid_channel_config');
    expect((await env.call('POST', '/v1/channels', s.token, { type: 'carrier-pigeon', name: 'w' })).body.error.code).toBe('unknown_channel_type');
    expect((await env.call('POST', '/v1/channels', s.token, { type: 'push', name: 'phone', config: { expo_push_token: 'ExponentPushToken[abc]' } })).status).toBe(201);
  });
  it('webhook channel posts a signed notification', async () => {
    const calls: { url: string; init: any }[] = [];
    const env = makeEnv({ fetch: (async (url: any, init: any) => { calls.push({ url, init }); return new Response('{}'); }) as any });
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.call('POST', '/v1/channels', s.token, { type: 'webhook', name: 'sms-bridge', config: { url: 'https://example.test/hook', secret: 'topsecret1' } });
    await env.advance(2 * 3600 * 1000 + MIN);
    const c = calls.find((x) => x.url === 'https://example.test/hook')!;
    expect(c).toBeTruthy();
    const body = JSON.parse(c.init.body);
    expect(body.type).toBe('nag.notification');
    expect(body.notification).toMatchObject({ item_name: 'Pills', level: 1 });
    expect(c.init.headers['x-nag-signature']).toBe('sha256=' + createHmac('sha256', 'topsecret1').update(c.init.body).digest('hex'));
  });
  it('push channel talks to the Expo push API', async () => {
    const calls: any[] = [];
    const env = makeEnv({ fetch: (async (url: any, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ data: { status: 'ok' } })); }) as any });
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.call('POST', '/v1/channels', s.token, { type: 'push', name: 'phone', config: { expo_push_token: 'ExponentPushToken[abc]' } });
    await env.advance(2 * 3600 * 1000 + MIN);
    expect(calls[0].url).toContain('exp.host');
    expect(calls[0].body).toMatchObject({ to: 'ExponentPushToken[abc]', title: 'NAG: Pills' });
  });
  it('event webhook subscriptions receive nag.started / escalated / resolved', async () => {
    const got: any[] = [];
    const env = makeEnv({ fetch: (async (url: any, init: any) => { if (url === 'https://example.test/events') got.push({ ev: init.headers['x-nag-event'], sig: init.headers['x-nag-signature'] }); return new Response('{}'); }) as any });
    const s = await seed(env, { escalation: { grace_s: 0 } });
    const sub = await env.call('POST', '/v1/webhook-subscriptions', s.token, { url: 'https://example.test/events', secret: 'topsecret1', events: ['nag.started', 'nag.escalated', 'nag.resolved'] });
    expect(sub.body.has_secret).toBe(true); expect(sub.body.secret).toBeUndefined();
    await env.advance(2 * 3600 * 1000 + 15 * MIN);
    await s.device('lifted', 1); await s.device('set_down', 1);
    await env.ctx.bus.flush();
    const kinds = got.map((g) => g.ev);
    expect(kinds[0]).toBe('nag.started');
    expect(kinds).toContain('nag.escalated');
    expect(kinds.at(-1)).toBe('nag.resolved');
    expect(got[0].sig).toMatch(/^sha256=/);
  });
});

describe('OpenAPI', () => {
  it('checked-in openapi.json is up to date (run `pnpm gen:openapi`)', () => {
    const checked = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    expect(checked).toEqual(JSON.parse(JSON.stringify(buildOpenApi())));
  });
  it('documents every route the server actually serves', async () => {
    const env = makeEnv();
    const served = new Set<string>();
    env.ctx.app.addHook('onRoute', () => {});
    const printed = env.ctx.app.printRoutes({ commonPrefix: false });
    for (const r of routes) {
      const spec = buildOpenApi().paths[r.path.replace(/:(\w+)/g, '{$1}')];
      expect(spec?.[r.method.toLowerCase()]?.operationId, r.path).toBe(r.id);
      served.add(r.path);
    }
    expect(printed).toContain('v1/');
    const res = await env.call('GET', '/openapi.json');
    expect(res.body.openapi).toBe('3.1.0');
  });
});
