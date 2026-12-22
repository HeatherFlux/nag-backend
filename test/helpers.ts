import { loadConfig } from '../src/config.js';
import { createContext, type NagContext } from '../src/context.js';
import type { NagNotification, NotificationChannel } from '../src/channels.js';
import type { DB } from '../src/db.js';

export const T0 = Date.UTC(2026, 5, 1, 6, 0, 0); // Mon 2026-06-01 06:00Z
export const MIN = 60000;

export function makeEnv(opts: { db?: DB; start?: number; fetch?: typeof fetch } = {}) {
  const clock = { t: opts.start ?? T0 };
  const sent: NagNotification[] = [];
  const capture: NotificationChannel = {
    type: 'capture', validateConfig: (c) => (c ?? {}) as any,
    async send(n) { sent.push(n); },
  };
  const ctx: NagContext = createContext(
    { ...loadConfig({}), dbPath: ':memory:', offlineAfterS: 600 },
    { db: opts.db, now: () => clock.t, channels: [capture], log: () => {}, fetch: opts.fetch ?? (async () => new Response('{}')) },
  );
  const events: { type: string; data: any }[] = [];
  ctx.bus.on((e) => events.push({ type: e.type, data: e.data }));

  const call = async (method: string, url: string, token?: string, body?: unknown) => {
    const r = await ctx.app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as any });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  /** advance fake time and run the engine */
  const advance = async (ms: number, step = 30000) => {
    const end = clock.t + ms;
    while (clock.t < end) { clock.t = Math.min(end, clock.t + step); await ctx.engine.tick(clock.t); }
  };
  return { ctx, clock, sent, events, call, advance };
}
export type Env = ReturnType<typeof makeEnv>;

/** account + capture channel + item + device + a daily schedule at 08:00 UTC */
export async function seed(env: Env, sched: Record<string, unknown> = {}, itemKind = 'generic') {
  const acc = await env.call('POST', '/v1/accounts', undefined, { email: 'a@example.com', password: 'password123' });
  const token = acc.body.token as string;
  await env.call('POST', '/v1/channels', token, { type: 'capture', name: 'cap' });
  const item = (await env.call('POST', '/v1/items', token, { name: 'Pills', kind: itemKind })).body;
  const dev = (await env.call('POST', '/v1/devices', token, { name: 'Puck', item_id: item.id })).body;
  const s = await env.call('POST', '/v1/schedules', token, { item_id: item.id, name: 'Morning', times: ['08:00'], ...sched });
  if (s.status !== 201) throw new Error(JSON.stringify(s.body));
  const device = (type: string, weight_g?: number, occurred_at?: string) =>
    env.call('POST', '/v1/device/events', dev.token, { events: [{ type, weight_g, occurred_at }] });
  return { token, item, dev, schedule: s.body, device, deviceToken: dev.token as string };
}
