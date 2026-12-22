import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { all, get, run, type DB, type Row } from './db.js';
import { routes, type RouteDef } from './routes.js';
import { ApiError, hashPassword, verifyPassword, iso, json, newId, newToken, sha256 } from './util.js';
import { Escalation, type EscalationConfig } from './schemas.js';
import { dueTimesBetween } from './localtime.js';
import { parseSchedule, type Engine } from './engine.js';
import type { EventBus } from './bus.js';
import type { ChannelRegistry, NagNotification } from './channels.js';
import { buildOpenApi } from './openapi.js';

export interface AppDeps {
  db: DB; bus: EventBus; engine: Engine; channels: ChannelRegistry;
  now: () => number; fetch: typeof fetch; offlineAfterS: number; allowRegistration: boolean; log?: (m: string) => void;
}

interface Ctx { accountId: string; deviceId?: string; body: any; query: any; params: Record<string, string>; reply: FastifyReply; req: FastifyRequest }
type Handler = (c: Ctx) => unknown | Promise<unknown>;

const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`);

export function buildApp(d: AppDeps): FastifyInstance {
  const { db } = d;
  const app = Fastify({ logger: false });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof ZodError)
      return reply.status(400).send({ error: { code: 'validation_error', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), details: err.issues } });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: { code: 'bad_request', message: err.message } });
    d.log?.(`unhandled: ${err?.stack ?? err}`);
    return reply.status(500).send({ error: { code: 'internal', message: 'Internal error' } });
  });
  app.setNotFoundHandler((_r, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'Route not found' } }));

  const bearer = (req: FastifyRequest) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new ApiError(401, 'unauthorized', 'Missing bearer token');
    return h.slice(7).trim();
  };
  const authAccount = (req: FastifyRequest): string => {
    const t = get(db, 'SELECT id, account_id FROM tokens WHERE hash=?', sha256(bearer(req)));
    if (!t) throw new ApiError(401, 'unauthorized', 'Invalid token');
    run(db, 'UPDATE tokens SET last_used_at=? WHERE id=?', d.now(), t.id);
    return t.account_id;
  };
  const authDevice = (req: FastifyRequest) => {
    const dev = get(db, 'SELECT id, account_id FROM devices WHERE token_hash=?', sha256(bearer(req)));
    if (!dev) throw new ApiError(401, 'unauthorized', 'Invalid device token');
    return dev as { id: string; account_id: string };
  };

  // ---- mappers
  const mItem = (r: Row) => ({ id: r.id, name: r.name, kind: r.kind, created_at: iso(r.created_at) });
  const mDevice = (r: Row) => ({
    id: r.id, name: r.name, item_id: r.item_id, created_at: iso(r.created_at), last_seen_at: iso(r.last_seen_at),
    last_state: r.last_state ?? null, last_weight_g: r.last_weight_g ?? null,
    online: r.last_seen_at != null && d.now() - r.last_seen_at <= d.offlineAfterS * 1000,
  });
  const mSchedule = (r: Row) => {
    const s = parseSchedule(r);
    const next = dueTimesBetween(s.times, s.days, s.timezone, d.now(), d.now() + 8 * 86400000)[0];
    return {
      id: s.id, item_id: s.item_id, name: s.name, times: s.times, days: s.days, timezone: s.timezone, enabled: s.enabled,
      lead_minutes: s.lead_minutes, require_return: s.require_return, min_weight_decrease_g: s.min_weight_decrease_g,
      accept_external_proof: s.accept_external_proof, escalation: s.escalation, created_at: iso(r.created_at),
      next_due_at: s.enabled && next ? iso(next) : null,
    };
  };
  const mEvent = (r: Row) => ({
    id: r.id, type: r.type, item_id: r.item_id, device_id: r.device_id, weight_g: r.weight_g, source: r.source, note: r.note,
    occurred_at: iso(r.occurred_at), received_at: iso(r.received_at), metadata: json(r.metadata, null),
  });
  const mSession = (r: Row) => ({
    id: r.id, schedule_id: r.schedule_id, item_id: r.item_id, due_at: iso(r.due_at), status: r.status, resolution: r.resolution,
    reason: r.last_reason, started_at: iso(r.started_at), expires_at: iso(r.expires_at), notify_count: r.notify_count,
    next_notify_at: iso(r.next_notify_at), resolved_at: iso(r.resolved_at), resolved_by_event: r.resolved_by_event,
  });
  const mChannel = (r: Row) => ({ id: r.id, type: r.type, name: r.name, config: json(r.config, {}), enabled: !!r.enabled, created_at: iso(r.created_at) });
  const mSub = (r: Row) => ({ id: r.id, url: r.url, events: json(r.events, []), enabled: !!r.enabled, has_secret: !!r.secret, created_at: iso(r.created_at) });

  // ---- ownership helpers
  const own = (table: string, id: string, acct: string, what: string): Row => {
    const r = get(db, `SELECT * FROM ${table} WHERE id=? AND account_id=?`, id, acct);
    if (!r) throw notFound(what);
    return r;
  };
  const checkItem = (id: string | null | undefined, acct: string) => { if (id) own('items', id, acct, 'item'); };
  const issueToken = (acct: string, name: string) => {
    const token = newToken('nag');
    run(db, 'INSERT INTO tokens (id,account_id,name,hash,created_at) VALUES (?,?,?,?,?)', newId('key'), acct, name, sha256(token), d.now());
    return token;
  };

  const h: Record<string, Handler> = {
    health: () => ({ ok: true, time: iso(d.now()) }),

    createAccount: ({ body, reply }) => {
      if (!d.allowRegistration) throw new ApiError(403, 'registration_closed', 'Registration is disabled on this server');
      const email = body.email.toLowerCase();
      if (get(db, 'SELECT 1 x FROM accounts WHERE email=?', email)) throw new ApiError(409, 'conflict', 'Email already registered');
      const id = newId('acc'); const now = d.now();
      run(db, 'INSERT INTO accounts (id,email,password_hash,created_at) VALUES (?,?,?,?)', id, email, hashPassword(body.password), now);
      return { account: { id, email, created_at: iso(now) }, token: issueToken(id, 'login') };
    },
    login: ({ body }) => {
      const a = get(db, 'SELECT * FROM accounts WHERE email=?', body.email.toLowerCase());
      if (!a || !verifyPassword(body.password, a.password_hash)) throw new ApiError(401, 'unauthorized', 'Wrong email or password');
      return { token: issueToken(a.id, 'login') };
    },
    getAccount: ({ accountId }) => { const a = get(db, 'SELECT * FROM accounts WHERE id=?', accountId)!; return { id: a.id, email: a.email, created_at: iso(a.created_at) }; },
    listApiKeys: ({ accountId }) => ({ data: all(db, 'SELECT * FROM tokens WHERE account_id=? ORDER BY created_at', accountId).map((t) => ({ id: t.id, name: t.name, created_at: iso(t.created_at), last_used_at: iso(t.last_used_at) })) }),
    createApiKey: ({ accountId, body }) => {
      const token = issueToken(accountId, body.name);
      const t = get(db, 'SELECT * FROM tokens WHERE hash=?', sha256(token))!;
      return { id: t.id, name: t.name, created_at: iso(t.created_at), last_used_at: null, token };
    },
    deleteApiKey: ({ accountId, params }) => { own('tokens', params.id, accountId, 'api key'); run(db, 'DELETE FROM tokens WHERE id=?', params.id); },

    listItems: ({ accountId }) => ({ data: all(db, 'SELECT * FROM items WHERE account_id=? ORDER BY created_at', accountId).map(mItem) }),
    createItem: ({ accountId, body }) => {
      const id = newId('item');
      run(db, 'INSERT INTO items (id,account_id,name,kind,created_at) VALUES (?,?,?,?,?)', id, accountId, body.name, body.kind, d.now());
      return mItem(get(db, 'SELECT * FROM items WHERE id=?', id)!);
    },
    getItem: ({ accountId, params }) => mItem(own('items', params.id, accountId, 'item')),
    updateItem: ({ accountId, params, body }) => {
      const r = own('items', params.id, accountId, 'item');
      run(db, 'UPDATE items SET name=?, kind=? WHERE id=?', body.name ?? r.name, body.kind ?? r.kind, r.id);
      return mItem(get(db, 'SELECT * FROM items WHERE id=?', r.id)!);
    },
    deleteItem: ({ accountId, params }) => { own('items', params.id, accountId, 'item'); run(db, 'DELETE FROM items WHERE id=?', params.id); },

    listDevices: ({ accountId }) => ({ data: all(db, 'SELECT * FROM devices WHERE account_id=? ORDER BY created_at', accountId).map(mDevice) }),
    createDevice: ({ accountId, body }) => {
      checkItem(body.item_id, accountId);
      const id = newId('dev'); const token = newToken('ndt');
      run(db, 'INSERT INTO devices (id,account_id,name,item_id,token_hash,created_at) VALUES (?,?,?,?,?,?)', id, accountId, body.name, body.item_id ?? null, sha256(token), d.now());
      return { ...mDevice(get(db, 'SELECT * FROM devices WHERE id=?', id)!), token };
    },
    getDevice: ({ accountId, params }) => mDevice(own('devices', params.id, accountId, 'device')),
    updateDevice: ({ accountId, params, body }) => {
      const r = own('devices', params.id, accountId, 'device');
      if (body.item_id !== undefined) checkItem(body.item_id, accountId);
      run(db, 'UPDATE devices SET name=?, item_id=? WHERE id=?', body.name ?? r.name, body.item_id === undefined ? r.item_id : body.item_id, r.id);
      return mDevice(get(db, 'SELECT * FROM devices WHERE id=?', r.id)!);
    },
    rotateDeviceToken: ({ accountId, params }) => {
      own('devices', params.id, accountId, 'device');
      const token = newToken('ndt');
      run(db, 'UPDATE devices SET token_hash=? WHERE id=?', sha256(token), params.id);
      return { token };
    },
    deleteDevice: ({ accountId, params }) => { own('devices', params.id, accountId, 'device'); run(db, 'DELETE FROM devices WHERE id=?', params.id); },

    listSchedules: ({ accountId, query }) => ({
      data: (query.item_id
        ? all(db, 'SELECT * FROM schedules WHERE account_id=? AND item_id=? ORDER BY created_at', accountId, query.item_id)
        : all(db, 'SELECT * FROM schedules WHERE account_id=? ORDER BY created_at', accountId)).map(mSchedule),
    }),
    createSchedule: ({ accountId, body }) => {
      checkItem(body.item_id, accountId);
      const id = newId('sch');
      run(db, `INSERT INTO schedules (id,account_id,item_id,name,times,days,timezone,enabled,lead_minutes,require_return,
        min_weight_decrease_g,accept_external_proof,escalation,cursor_ms,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, accountId, body.item_id, body.name, JSON.stringify([...new Set(body.times)].sort()), JSON.stringify([...new Set(body.days)].sort()),
      body.timezone, body.enabled ? 1 : 0, body.lead_minutes, body.require_return ? 1 : 0, body.min_weight_decrease_g,
      body.accept_external_proof ? 1 : 0, JSON.stringify(body.escalation), d.now(), d.now());
      return mSchedule(get(db, 'SELECT * FROM schedules WHERE id=?', id)!);
    },
    getSchedule: ({ accountId, params }) => mSchedule(own('schedules', params.id, accountId, 'schedule')),
    updateSchedule: ({ accountId, params, body }) => {
      const r = own('schedules', params.id, accountId, 'schedule');
      const cur = parseSchedule(r);
      const esc: EscalationConfig = Escalation.parse({ ...cur.escalation, ...(body.escalation ?? {}) });
      const pick = <K extends string>(k: K, fallback: any) => (body[k] === undefined ? fallback : body[k]);
      run(db, `UPDATE schedules SET name=?,times=?,days=?,timezone=?,enabled=?,lead_minutes=?,require_return=?,
        min_weight_decrease_g=?,accept_external_proof=?,escalation=? WHERE id=?`,
      pick('name', cur.name), JSON.stringify(pick('times', cur.times)), JSON.stringify(pick('days', cur.days)), pick('timezone', cur.timezone),
      pick('enabled', cur.enabled) ? 1 : 0, pick('lead_minutes', cur.lead_minutes), pick('require_return', cur.require_return) ? 1 : 0,
      pick('min_weight_decrease_g', cur.min_weight_decrease_g), pick('accept_external_proof', cur.accept_external_proof) ? 1 : 0,
      JSON.stringify(esc), r.id);
      return mSchedule(get(db, 'SELECT * FROM schedules WHERE id=?', r.id)!);
    },
    deleteSchedule: ({ accountId, params }) => { own('schedules', params.id, accountId, 'schedule'); run(db, 'DELETE FROM schedules WHERE id=?', params.id); },

    reportProof: ({ accountId, body }) => {
      let itemId = body.item_id as string | undefined;
      if (body.schedule_id) {
        const s = own('schedules', body.schedule_id, accountId, 'schedule');
        if (itemId && itemId !== s.item_id) throw new ApiError(400, 'validation_error', 'schedule_id does not belong to item_id');
        itemId = s.item_id;
      }
      checkItem(itemId, accountId);
      const now = d.now();
      const at = Math.min(body.occurred_at ? Date.parse(body.occurred_at) : now, now);
      const id = newId('evt');
      run(db, `INSERT INTO proof_events (id,account_id,item_id,device_id,type,weight_g,source,note,occurred_at,received_at,metadata)
        VALUES (?,?,?,NULL,'proof',NULL,?,?,?,?,?)`, id, accountId, itemId, body.source, body.note ?? null, at, now, body.metadata ? JSON.stringify(body.metadata) : null);
      d.bus.emit(accountId, 'proof.received', { event_id: id, item_id: itemId, source: body.source }, now);
      const resolved = d.engine.evaluateItem(itemId!, now);
      return { event: mEvent(get(db, 'SELECT * FROM proof_events WHERE id=?', id)!), resolved_sessions: resolved };
    },
    listProofEvents: ({ accountId, query }) => {
      const lim = query.limit ?? 100;
      const rows = query.item_id
        ? all(db, 'SELECT * FROM proof_events WHERE account_id=? AND item_id=? ORDER BY occurred_at DESC, seq DESC LIMIT ?', accountId, query.item_id, lim)
        : all(db, 'SELECT * FROM proof_events WHERE account_id=? ORDER BY occurred_at DESC, seq DESC LIMIT ?', accountId, lim);
      return { data: rows.map(mEvent) };
    },
    ingestDeviceEvents: ({ deviceId, accountId, body, reply }) => {
      const now = d.now();
      let dev = get(db, 'SELECT * FROM devices WHERE id=?', deviceId!)!;
      const events = (body.events as any[])
        .map((e) => ({ ...e, at: Math.min(e.occurred_at ? Date.parse(e.occurred_at) : now, now) }))
        .sort((a, b) => a.at - b.at);
      let accepted = 0;
      for (const e of events) {
        accepted++;
        const prev = get(db, 'SELECT * FROM proof_events WHERE device_id=? ORDER BY occurred_at DESC, seq DESC LIMIT 1', dev.id);
        // heartbeats: skip storing a weight reading that is within 2 g of the previous weight reading
        if (e.type === 'weight' && prev?.type === 'weight' && e.weight_g != null && prev.weight_g != null && Math.abs(prev.weight_g - e.weight_g) < 2) continue;
        run(db, `INSERT INTO proof_events (id,account_id,item_id,device_id,type,weight_g,source,note,occurred_at,received_at,metadata)
          VALUES (?,?,?,?,?,?,?,NULL,?,?,NULL)`, newId('evt'), accountId, dev.item_id, dev.id, e.type, e.weight_g ?? null, 'device', e.at, now);
      }
      const last = events[events.length - 1];
      const lastState = [...events].reverse().find((e) => e.type !== 'weight');
      const lastWeight = [...events].reverse().find((e) => e.weight_g != null);
      run(db, `UPDATE devices SET last_seen_at=?, offline_notified=0, last_state=COALESCE(?,last_state), last_weight_g=COALESCE(?,last_weight_g) WHERE id=?`,
        now, lastState ? lastState.type : null, lastWeight ? lastWeight.weight_g : null, dev.id);
      void last;
      const resolved = dev.item_id ? d.engine.evaluateItem(dev.item_id, now) : [];
      return { accepted, server_time: iso(now), resolved_sessions: resolved };
    },

    listNagSessions: ({ accountId, query }) => {
      const where = ['account_id=?']; const p: any[] = [accountId];
      if (query.status) { where.push('status=?'); p.push(query.status); }
      if (query.item_id) { where.push('item_id=?'); p.push(query.item_id); }
      return { data: all(db, `SELECT * FROM nag_sessions WHERE ${where.join(' AND ')} ORDER BY due_at DESC LIMIT ?`, ...p, query.limit ?? 100).map(mSession) };
    },
    getNagSession: ({ accountId, params }) => mSession(own('nag_sessions', params.id, accountId, 'nag session')),

    listChannels: ({ accountId }) => ({ data: all(db, 'SELECT * FROM channels WHERE account_id=? ORDER BY created_at', accountId).map(mChannel) }),
    createChannel: ({ accountId, body }) => {
      const ch = d.channels.get(body.type);
      if (!ch) throw new ApiError(400, 'unknown_channel_type', `Unknown channel type "${body.type}". Available: ${d.channels.types().join(', ')}`);
      const config = validateConfig(ch, body.config);
      const id = newId('chn');
      run(db, 'INSERT INTO channels (id,account_id,type,name,config,enabled,created_at) VALUES (?,?,?,?,?,?,?)', id, accountId, body.type, body.name, JSON.stringify(config), body.enabled ? 1 : 0, d.now());
      return mChannel(get(db, 'SELECT * FROM channels WHERE id=?', id)!);
    },
    updateChannel: ({ accountId, params, body }) => {
      const r = own('channels', params.id, accountId, 'channel');
      const config = body.config === undefined ? json(r.config, {}) : validateConfig(d.channels.get(r.type)!, body.config);
      run(db, 'UPDATE channels SET name=?, config=?, enabled=? WHERE id=?', body.name ?? r.name, JSON.stringify(config), (body.enabled ?? !!r.enabled) ? 1 : 0, r.id);
      return mChannel(get(db, 'SELECT * FROM channels WHERE id=?', r.id)!);
    },
    deleteChannel: ({ accountId, params }) => { own('channels', params.id, accountId, 'channel'); run(db, 'DELETE FROM channels WHERE id=?', params.id); },
    testChannel: async ({ accountId, params }) => {
      const r = own('channels', params.id, accountId, 'channel');
      const n: NagNotification = {
        session_id: 'test', schedule_id: 'test', schedule_name: 'Test', item_id: 'test', item_name: 'Test item', due_at: iso(d.now())!,
        level: 1, next_in_s: 600, reason: 'no_proof', title: 'NAG: test', message: 'This is a test notification from NAG.', also: [],
      };
      try { await d.channels.get(r.type)!.send(n, json(r.config, {}), { fetch: d.fetch, log: d.log ?? (() => {}) }); return { ok: true }; }
      catch (e) { return { ok: false, error: String((e as Error).message ?? e) }; }
    },

    listSubscriptions: ({ accountId }) => ({ data: all(db, 'SELECT * FROM subscriptions WHERE account_id=? ORDER BY created_at', accountId).map(mSub) }),
    createSubscription: ({ accountId, body }) => {
      const id = newId('sub');
      run(db, 'INSERT INTO subscriptions (id,account_id,url,secret,events,enabled,created_at) VALUES (?,?,?,?,?,?,?)', id, accountId, body.url, body.secret ?? null, JSON.stringify(body.events), body.enabled ? 1 : 0, d.now());
      return mSub(get(db, 'SELECT * FROM subscriptions WHERE id=?', id)!);
    },
    updateSubscription: ({ accountId, params, body }) => {
      const r = own('subscriptions', params.id, accountId, 'subscription');
      run(db, 'UPDATE subscriptions SET url=?, secret=?, events=?, enabled=? WHERE id=?', body.url ?? r.url, body.secret ?? r.secret,
        JSON.stringify(body.events ?? json(r.events, [])), (body.enabled ?? !!r.enabled) ? 1 : 0, r.id);
      return mSub(get(db, 'SELECT * FROM subscriptions WHERE id=?', r.id)!);
    },
    deleteSubscription: ({ accountId, params }) => { own('subscriptions', params.id, accountId, 'subscription'); run(db, 'DELETE FROM subscriptions WHERE id=?', params.id); },

    eventStream: ({ accountId, reply, req }) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      const off = d.bus.on((e) => { if (e.account_id === accountId) res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); });
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.raw.on('close', () => { off(); clearInterval(ping); });
      return reply;
    },
  };

  function validateConfig(ch: { validateConfig(c: unknown): Record<string, unknown> }, config: unknown) {
    try { return ch.validateConfig(config); }
    catch (e) { throw new ApiError(400, 'invalid_channel_config', e instanceof ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : String(e)); }
  }

  for (const r of routes as RouteDef[]) {
    const handler = h[r.id];
    if (!handler) throw new Error(`No handler for ${r.id}`);
    app.route({
      method: r.method, url: r.path,
      handler: async (req, reply) => {
        let accountId = ''; let deviceId: string | undefined;
        if (r.auth === 'account') accountId = authAccount(req);
        if (r.auth === 'device') { const dev = authDevice(req); accountId = dev.account_id; deviceId = dev.id; }
        const body = r.body ? r.body.parse(req.body ?? {}) : undefined;
        const query = r.query ? r.query.parse(req.query ?? {}) : {};
        const out = await handler({ accountId, deviceId, body, query, params: req.params as any, reply, req });
        if (r.contentType) return reply;
        if (r.status === 204) return reply.status(204).send();
        return reply.status(r.status).send(out);
      },
    });
  }

  app.get('/openapi.json', async () => buildOpenApi());
  return app;
}
