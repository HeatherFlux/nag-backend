import { createHmac } from 'node:crypto';
import { all, type DB } from './db.js';
import { newId, json } from './util.js';
import type { NagEventT } from './schemas.js';

type Listener = (e: NagEventT) => void;
type FetchLike = typeof fetch;

/** In-process event bus. SSE streams and webhook subscriptions both hang off it. */
export class EventBus {
  private listeners = new Set<Listener>();
  constructor(private db: DB, private fetchImpl: FetchLike = fetch, private log: (m: string) => void = () => {}) {
    this.listeners.add((e) => void this.deliverWebhooks(e));
  }
  on(l: Listener) { this.listeners.add(l); return () => this.listeners.delete(l); }
  emit(accountId: string, type: NagEventT['type'], data: Record<string, unknown>, nowMs = Date.now()) {
    const e: NagEventT = { id: newId('evt'), type, created_at: new Date(nowMs).toISOString(), account_id: accountId, data };
    for (const l of this.listeners) { try { l(e); } catch (err) { this.log(`listener error ${err}`); } }
    return e;
  }

  /** Pending deliveries are awaited by tests via flush(). */
  private inflight = new Set<Promise<void>>();
  async flush() { await Promise.all([...this.inflight]); }

  private async deliverWebhooks(e: NagEventT) {
    const subs = all(this.db, 'SELECT * FROM subscriptions WHERE account_id=? AND enabled=1', e.account_id)
      .filter((s) => json<string[]>(s.events, []).includes(e.type));
    for (const s of subs) {
      const p = this.post(s.url, s.secret, e).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    }
  }
  private async post(url: string, secret: string | null, e: NagEventT) {
    const body = JSON.stringify(e);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-nag-event': e.type, 'x-nag-event-id': e.id };
    if (secret) headers['x-nag-signature'] = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await this.fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
        if (r.ok) return;
        this.log(`subscription ${url} -> ${r.status}`);
      } catch (err) { this.log(`subscription ${url} failed: ${err}`); }
      await new Promise((r) => setTimeout(r, attempt * 500));
    }
  }
}
