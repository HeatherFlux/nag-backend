import { describe, expect, it } from 'vitest';
import { dueTimesBetween, zonedToUtc } from '../src/localtime.js';
import { intervalAfter } from '../src/engine.js';
import { Escalation } from '../src/schemas.js';
import { MIN, makeEnv, seed, T0 } from './helpers.js';

const at = (h: number, m = 0) => Date.UTC(2026, 5, 1, h, m);

describe('time zones', () => {
  it('handles spring-forward gap and fall-back overlap', () => {
    // New York 2026-03-08 02:30 does not exist -> resolves to 03:30 EDT (07:30Z)
    expect(new Date(zonedToUtc(2026, 3, 8, 2, 30, 'America/New_York')).toISOString()).toBe('2026-03-08T07:30:00.000Z');
    // 2026-11-01 01:30 happens twice -> first (EDT, 05:30Z)
    expect(new Date(zonedToUtc(2026, 11, 1, 1, 30, 'America/New_York')).toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('keeps 08:00 local across DST', () => {
    const all = Array(7).fill(0).map((_, i) => i);
    const before = dueTimesBetween(['08:00'], all, 'America/New_York', Date.UTC(2026, 2, 7, 0), Date.UTC(2026, 2, 7, 23));
    const after = dueTimesBetween(['08:00'], all, 'America/New_York', Date.UTC(2026, 2, 9, 0), Date.UTC(2026, 2, 9, 23));
    expect(new Date(before[0]).toISOString()).toBe('2026-03-07T13:00:00.000Z'); // EST
    expect(new Date(after[0]).toISOString()).toBe('2026-03-09T12:00:00.000Z'); // EDT
  });
  it('respects days of week', () => {
    // Mon only; range covers a whole week
    const r = dueTimesBetween(['08:00'], [1], 'UTC', Date.UTC(2026, 5, 1, 9), Date.UTC(2026, 5, 15, 9));
    expect(r.map((x) => new Date(x).getUTCDate())).toEqual([8, 15]);
  });
});

describe('escalation intervals', () => {
  it('shrinks and respects the floor', () => {
    const e = Escalation.parse({ initial_interval_s: 600, factor: 0.5, min_interval_s: 100 });
    expect([1, 2, 3, 4, 5].map((n) => intervalAfter(e, n))).toEqual([600, 300, 150, 100, 100]);
  });
});

describe('nag loop', () => {
  it('opens a session at the due time, nags faster and faster, and stops on proof', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0, initial_interval_s: 600, factor: 0.5, min_interval_s: 120 } });
    await env.advance(2 * 3600 * 1000 + 30000); // 06:00 -> just past 08:00
    expect(env.events.map((e) => e.type)).toContain('nag.started');
    await env.advance(60 * MIN);
    // notifications at 08:00, +10, +15 (5 min gap... 300), then 150, then floor 120
    expect(env.sent.length).toBeGreaterThanOrEqual(5);
    const gaps = env.events.filter((e) => e.type === 'nag.escalated').length;
    expect(gaps).toBe(env.sent.length - 1);
    expect(env.sent[2].title).toContain('#3');
    const open = (await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data;
    expect(open).toHaveLength(1);

    const before = env.sent.length;
    await s.device('lifted', 100);
    await s.device('set_down', 100);               // resolved immediately, no tick needed
    expect(env.events.at(-1)?.type).toBe('nag.resolved');
    await env.advance(2 * 3600 * 1000);
    expect(env.sent.length).toBe(before);
    const ses = (await env.call('GET', `/v1/nag-sessions/${open[0].id}`, s.token)).body;
    expect(ses.status).toBe('resolved');
    expect(ses.resolution).toBe('proof');
  });

  it('accepts proof that arrived before the due time (lead window)', async () => {
    const env = makeEnv();
    const s = await seed(env);
    await env.advance(90 * MIN);   // 07:30
    await s.device('lifted', 50); await s.device('set_down', 50);
    await env.advance(2 * 3600 * 1000);
    expect(env.sent).toHaveLength(0);
    const ses = (await env.call('GET', '/v1/nag-sessions', s.token)).body.data;
    expect(ses[0].status).toBe('resolved');
  });

  it('expires after max_duration and late proof still resolves it', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0, max_duration_s: 3600 } });
    await env.advance(4 * 3600 * 1000); // 10:00
    let ses = (await env.call('GET', '/v1/nag-sessions', s.token)).body.data[0];
    expect(ses.status).toBe('expired');
    expect(env.events.map((e) => e.type)).toContain('nag.expired');
    const r = await env.call('POST', '/v1/proof', s.token, { item_id: s.item.id, source: 'script' });
    expect(r.body.resolved_sessions).toEqual([ses.id]);
    ses = (await env.call('GET', `/v1/nag-sessions/${ses.id}`, s.token)).body;
    expect(ses.status).toBe('resolved');
    expect(ses.resolution).toBe('late_proof');
  });

  it('a puck uploading a backlog (occurred_at in the past) resolves the session', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.advance(2 * 3600 * 1000 + 20 * MIN);
    expect(env.sent.length).toBeGreaterThan(0);
    const lift = new Date(at(8, 5)).toISOString(), down = new Date(at(8, 6)).toISOString();
    const r = await env.call('POST', '/v1/device/events', s.deviceToken, { events: [
      { type: 'set_down', weight_g: 80, occurred_at: down }, { type: 'lifted', weight_g: 80, occurred_at: lift }] }); // out of order
    expect(r.body.resolved_sessions).toHaveLength(1);
  });

  it('lifted but never put back keeps nagging with reason not_returned', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.advance(2 * 3600 * 1000);
    await s.device('lifted', 100);
    await env.advance(30 * MIN);
    expect(env.sent.at(-1)?.reason).toBe('not_returned');
    expect(env.sent.at(-1)?.message).toMatch(/put it back/);
    await s.device('set_down', 100);
    expect((await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data).toHaveLength(0);
  });

  it('pill schedule: same weight does not count, lighter does', async () => {
    const env = makeEnv();
    const s = await seed(env, { min_weight_decrease_g: 0.5, escalation: { grace_s: 0 } }, 'pills');
    await env.advance(2 * 3600 * 1000);
    await s.device('lifted', 42.0);
    await s.device('set_down', 42.0);
    await env.advance(15 * MIN);
    expect(env.sent.at(-1)?.reason).toBe('weight_unchanged');
    expect((await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data).toHaveLength(1);
    await s.device('lifted', 42.0);
    await s.device('set_down', 41.2);
    expect((await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data).toHaveLength(0);
  });

  it('device offline: says so, emits device.offline, and external proof still works', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await s.device('weight', 10);
    await env.advance(2 * 3600 * 1000 + 20 * MIN);
    expect(env.events.map((e) => e.type)).toContain('device.offline');
    expect(env.sent.at(-1)?.reason).toBe('device_offline');
    await env.call('POST', '/v1/proof', s.token, { schedule_id: s.schedule.id, source: 'home-assistant' });
    expect((await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data).toHaveLength(0);
  });

  it('external proof can be refused by a schedule', async () => {
    const env = makeEnv();
    const s = await seed(env, { accept_external_proof: false, escalation: { grace_s: 0 } });
    await env.advance(2 * 3600 * 1000 + MIN);
    const r = await env.call('POST', '/v1/proof', s.token, { item_id: s.item.id });
    expect(r.body.resolved_sessions).toHaveLength(0);
  });

  it('overlapping schedules: one notification per tick, one lift resolves both', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.call('POST', '/v1/schedules', s.token, { item_id: s.item.id, name: 'Also morning', times: ['08:00'], escalation: { grace_s: 0 } });
    await env.advance(2 * 3600 * 1000 + MIN);
    expect(env.sent).toHaveLength(1);
    expect([env.sent[0].schedule_name, ...env.sent[0].also].sort()).toEqual(['Also morning', 'Morning']);
    await s.device('lifted', 5); await s.device('set_down', 5);
    expect((await env.call('GET', '/v1/nag-sessions?status=open', s.token)).body.data).toHaveLength(0);
    expect((await env.call('GET', '/v1/nag-sessions?status=resolved', s.token)).body.data).toHaveLength(2);
  });

  it('survives a server restart mid-session without bursting or repeating', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0, initial_interval_s: 600, factor: 1 } });
    await env.advance(2 * 3600 * 1000 + 15 * MIN);
    const sentBefore = env.sent.length;
    expect(sentBefore).toBe(2); // 08:00, 08:10
    // "restart": new context on the same database, clock jumps 3 hours (server was down)
    const env2 = makeEnv({ db: env.ctx.db, start: env.clock.t });
    env2.clock.t += 3 * 3600 * 1000;
    // channel rows live in the db, so the capture channel is still configured
    await env2.ctx.engine.tick(env2.clock.t);
    expect(env2.sent.length).toBeLessThanOrEqual(1); // at most a single catch-up (and the session may have expired)
    await env2.advance(10 * MIN);
    expect(env2.sent.length).toBeLessThanOrEqual(2);
  });

  it('does not create sessions for occurrences before the schedule existed, and DST local time is honoured', async () => {
    const env = makeEnv({ start: Date.UTC(2026, 2, 8, 0, 0) }); // NY spring-forward day
    const s = await seed(env, { timezone: 'America/New_York', times: ['08:00'], escalation: { grace_s: 0 } });
    await env.advance(6 * 3600 * 1000);   // 06:00Z (01:00 EST) -> nothing due
    expect(env.sent).toHaveLength(0);
    await env.advance(2 * 3600 * 1000);  // 08:00Z = 04:00 EDT, still not due (due is 12:00Z)
    expect(env.sent).toHaveLength(0);
    await env.advance(4 * 3600 * 1000 + MIN);  // 12:01Z = 08:01 EDT
    expect(env.sent).toHaveLength(1);
    expect(s.schedule.timezone).toBe('America/New_York');
  });

  it('a failing channel never stops escalation', async () => {
    const env = makeEnv();
    const s = await seed(env, { escalation: { grace_s: 0 } });
    await env.call('POST', '/v1/channels', s.token, { type: 'webhook', name: 'w', config: { url: 'http://127.0.0.1:1/x' } });
    env.ctx.channels.register({ type: 'webhook', validateConfig: (c) => c as any, send: async () => { throw new Error('boom'); } });
    await env.advance(2 * 3600 * 1000 + 30 * MIN);
    expect(env.sent.length).toBeGreaterThan(1);
  });
});
