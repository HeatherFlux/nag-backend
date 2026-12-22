import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { EventBus } from './bus.js';
import { ChannelRegistry, pushChannel, webhookChannel, type NagNotification, type NotificationChannel } from './channels.js';
import type { Config } from './config.js';
import { all, openDb, run, type DB } from './db.js';
import { Engine, type Notifier } from './engine.js';
import { json, newId } from './util.js';

export interface Overrides { db?: DB; now?: () => number; fetch?: typeof fetch; channels?: NotificationChannel[]; log?: (m: string) => void }
export interface NagContext { app: FastifyInstance; engine: Engine; bus: EventBus; db: DB; channels: ChannelRegistry; start(): void; stop(): void }

/** Wire everything together. Custom channels can be passed in `overrides.channels` (see docs/CHANNELS.md). */
export function createContext(config: Config, o: Overrides = {}): NagContext {
  let db = o.db;
  if (!db) { if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true }); db = openDb(config.dbPath); }
  const now = o.now ?? Date.now;
  const f = o.fetch ?? fetch;
  const log = o.log ?? ((m: string) => console.error(`[nag] ${m}`));
  const bus = new EventBus(db, f, log);
  const channels = new ChannelRegistry().register(webhookChannel).register(pushChannel({ endpoint: config.expoPushEndpoint, accessToken: config.expoAccessToken }));
  for (const c of o.channels ?? []) channels.register(c);

  const notifier: Notifier = {
    async send(accountId: string, n: NagNotification) {
      const rows = all(db!, 'SELECT * FROM channels WHERE account_id=? AND enabled=1', accountId);
      await Promise.all(rows.map(async (row) => {
        const ch = channels.get(row.type);
        let status = 'sent', error: string | null = null;
        try {
          if (!ch) throw new Error(`channel type ${row.type} not registered`);
          await ch.send(n, json(row.config, {}), { fetch: f, log });
        } catch (e) { status = 'failed'; error = String((e as Error).message ?? e); log(`channel ${row.id} (${row.type}) failed: ${error}`); }
        run(db!, 'INSERT INTO deliveries (id,session_id,channel_id,status,error,created_at) VALUES (?,?,?,?,?,?)', newId('dlv'), n.session_id, row.id, status, error, now());
      }));
    },
  };
  const engine = new Engine({ db, bus, notifier, offlineAfterS: config.offlineAfterS, log });
  const app = buildApp({ db, bus, engine, channels, now, fetch: f, offlineAfterS: config.offlineAfterS, allowRegistration: config.allowRegistration, log });

  let timer: NodeJS.Timeout | undefined;
  return {
    app, engine, bus, db, channels,
    start() { timer = setInterval(() => engine.tick(now()).catch((e) => log(`tick failed: ${e}`)), config.tickMs); },
    stop() { if (timer) clearInterval(timer); },
  };
}
