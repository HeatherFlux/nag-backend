import { createHmac } from 'node:crypto';
import { z } from 'zod';

/** What a channel receives for every nag notification. Stable public contract (see ARCHITECTURE.md). */
export interface NagNotification {
  session_id: string;
  schedule_id: string;
  schedule_name: string;
  item_id: string;
  item_name: string;
  due_at: string;
  /** 1 for the first notification, 2 for the second, ... */
  level: number;
  /** Seconds until the next notification if proof still has not arrived. */
  next_in_s: number;
  reason: 'no_proof' | 'not_returned' | 'weight_unchanged' | 'device_offline';
  title: string;
  message: string;
  /** Other items that are also being nagged right now (overlapping schedules). */
  also: string[];
}

export interface ChannelContext { fetch: typeof fetch; log: (m: string) => void }

export interface NotificationChannel {
  /** Unique type name used in `notification_channels.type`. */
  type: string;
  /** Throw (e.g. via zod `.parse`) if config is invalid. Returns the normalised config. */
  validateConfig(config: unknown): Record<string, unknown>;
  /** Deliver one notification. Throw to report failure (it is logged; the engine keeps escalating). */
  send(n: NagNotification, config: Record<string, unknown>, ctx: ChannelContext): Promise<void>;
}

export class ChannelRegistry {
  private m = new Map<string, NotificationChannel>();
  register(c: NotificationChannel) { this.m.set(c.type, c); return this; }
  get(type: string) { return this.m.get(type); }
  types() { return [...this.m.keys()]; }
}

// ---- built-in: webhook ------------------------------------------------------
const WebhookConfig = z.object({
  url: z.string().url(),
  secret: z.string().min(8).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const webhookChannel: NotificationChannel = {
  type: 'webhook',
  validateConfig: (c) => WebhookConfig.parse(c),
  async send(n, config, ctx) {
    const cfg = WebhookConfig.parse(config);
    const body = JSON.stringify({ type: 'nag.notification', notification: n });
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(cfg.headers ?? {}) };
    if (cfg.secret) headers['x-nag-signature'] = 'sha256=' + createHmac('sha256', cfg.secret).update(body).digest('hex');
    const r = await ctx.fetch(cfg.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`webhook responded ${r.status}`);
  },
};

// ---- built-in: push (Expo push service -> APNs / FCM) -----------------------
const PushConfig = z.object({
  expo_push_token: z.string().regex(/^(Expo|Exponent)PushToken\[.+\]$/, 'must be an Expo push token'),
});

export function pushChannel(opts: { endpoint: string; accessToken?: string }): NotificationChannel {
  return {
    type: 'push',
    validateConfig: (c) => PushConfig.parse(c),
    async send(n, config, ctx) {
      const cfg = PushConfig.parse(config);
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
      if (opts.accessToken) headers.authorization = `Bearer ${opts.accessToken}`;
      const r = await ctx.fetch(opts.endpoint, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          to: cfg.expo_push_token, title: n.title, body: n.message, sound: 'default', priority: 'high',
          // later notifications are louder: Android channel + interruption level
          channelId: n.level >= 3 ? 'urgent' : 'default',
          interruptionLevel: n.level >= 3 ? 'time-sensitive' : 'active',
          data: { session_id: n.session_id, item_id: n.item_id, level: n.level },
        }),
      });
      if (!r.ok) throw new Error(`expo push responded ${r.status}`);
      const j: any = await r.json().catch(() => null);
      const status = j?.data?.status ?? j?.data?.[0]?.status;
      if (status === 'error') throw new Error(`expo push error: ${j?.data?.message ?? 'unknown'}`);
    },
  };
}
