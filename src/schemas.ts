import { z } from 'zod';
import { isValidTimezone } from './localtime.js';

const ts = z.string().describe('ISO-8601 UTC timestamp');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24h local time');
const tz = z.string().refine(isValidTimezone, 'must be an IANA time zone, e.g. Europe/London');

export const Escalation = z.object({
  grace_s: z.number().int().min(0).max(86400).default(300)
    .describe('Seconds after the due time before the first notification.'),
  initial_interval_s: z.number().int().min(10).max(86400).default(600)
    .describe('Gap between notification 1 and 2.'),
  factor: z.number().min(0.1).max(1).default(0.7)
    .describe('Each gap is the previous gap times this factor (1 = constant interval).'),
  min_interval_s: z.number().int().min(10).max(86400).default(60).describe('Floor for the gap.'),
  max_duration_s: z.number().int().min(60).max(7 * 86400).default(21600)
    .describe('Give up (session expires) this long after the due time.'),
});
export type EscalationConfig = z.infer<typeof Escalation>;

export const Error_ = z.object({ error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }) });

// ---- accounts / auth
export const Credentials = z.object({ email: z.string().email(), password: z.string().min(8).max(200) });
export const Account = z.object({ id: z.string(), email: z.string(), created_at: ts });
export const TokenResponse = z.object({ token: z.string().describe('Bearer token. Shown once.') });
export const AccountWithToken = z.object({ account: Account, token: z.string() });
export const ApiKeyCreate = z.object({ name: z.string().min(1).max(100) });
export const ApiKey = z.object({ id: z.string(), name: z.string(), created_at: ts, last_used_at: ts.nullable() });
export const ApiKeyCreated = ApiKey.extend({ token: z.string() });

// ---- items
export const ItemCreate = z.object({ name: z.string().min(1).max(100), kind: z.enum(['generic', 'pills', 'toothbrush', 'skincare', 'other']).default('generic') });
export const ItemUpdate = ItemCreate.partial();
export const Item = z.object({ id: z.string(), name: z.string(), kind: z.string(), created_at: ts });

// ---- devices
export const DeviceCreate = z.object({ name: z.string().min(1).max(100), item_id: z.string().nullable().optional() });
export const DeviceUpdate = z.object({ name: z.string().min(1).max(100).optional(), item_id: z.string().nullable().optional() });
export const Device = z.object({
  id: z.string(), name: z.string(), item_id: z.string().nullable(), created_at: ts,
  last_seen_at: ts.nullable(), last_state: z.enum(['lifted', 'set_down']).nullable(), last_weight_g: z.number().nullable(),
  online: z.boolean(),
});
export const DeviceCreated = Device.extend({ token: z.string().describe('Device token. Shown once; flash it onto the puck.') });

// ---- schedules
export const ScheduleCreate = z.object({
  item_id: z.string(),
  name: z.string().min(1).max(100),
  times: z.array(time).min(1).max(24).describe('Local times of day.'),
  days: z.array(z.number().int().min(0).max(6)).min(1).default([0, 1, 2, 3, 4, 5, 6]).describe('0 = Sunday.'),
  timezone: tz.default('UTC'),
  enabled: z.boolean().default(true),
  lead_minutes: z.number().int().min(0).max(720).default(60)
    .describe('Proof that arrives up to this many minutes BEFORE the due time still counts.'),
  require_return: z.boolean().default(true).describe('Item must be lifted and set back down.'),
  min_weight_decrease_g: z.number().positive().nullable().default(null)
    .describe('If set (pills), the item must come back at least this many grams lighter than before it was lifted.'),
  accept_external_proof: z.boolean().default(true).describe('Whether proof posted via POST /v1/proof counts.'),
  escalation: Escalation.default(Escalation.parse({})),
});
export const ScheduleUpdate = ScheduleCreate.omit({ item_id: true }).partial().extend({ escalation: Escalation.partial().optional() });
export const Schedule = ScheduleCreate.required().extend({
  id: z.string(), created_at: ts, next_due_at: ts.nullable(),
});

// ---- proof
export const ProofCreate = z.object({
  item_id: z.string().optional(), schedule_id: z.string().optional(),
  source: z.string().min(1).max(100).default('api').describe('Who is vouching, e.g. "home-assistant".'),
  note: z.string().max(500).optional(),
  occurred_at: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).refine((v) => v.item_id || v.schedule_id, 'item_id or schedule_id is required');
export const DeviceEventsCreate = z.object({
  events: z.array(z.object({
    type: z.enum(['lifted', 'set_down', 'weight']),
    weight_g: z.number().optional(),
    occurred_at: z.string().datetime().optional().describe('Device-side time; lets a puck upload a backlog after being offline.'),
  })).min(1).max(100),
});
export const ProofEvent = z.object({
  id: z.string(), type: z.enum(['lifted', 'set_down', 'weight', 'proof']), item_id: z.string().nullable(),
  device_id: z.string().nullable(), weight_g: z.number().nullable(), source: z.string(), note: z.string().nullable(),
  occurred_at: ts, received_at: ts, metadata: z.record(z.string(), z.unknown()).nullable(),
});
export const ProofResult = z.object({ event: ProofEvent, resolved_sessions: z.array(z.string()) });
export const DeviceEventsResult = z.object({ accepted: z.number(), server_time: ts, resolved_sessions: z.array(z.string()) });

// ---- sessions
export const NagSession = z.object({
  id: z.string(), schedule_id: z.string(), item_id: z.string(), due_at: ts,
  status: z.enum(['open', 'resolved', 'expired']),
  resolution: z.enum(['proof', 'late_proof']).nullable(),
  reason: z.enum(['no_proof', 'not_returned', 'weight_unchanged', 'device_offline']).nullable()
    .describe('Why proof has not been accepted yet (as of the last evaluation).'),
  started_at: ts, expires_at: ts, notify_count: z.number(), next_notify_at: ts.nullable(),
  resolved_at: ts.nullable(), resolved_by_event: z.string().nullable(),
});

// ---- channels
export const ChannelCreate = z.object({
  type: z.string().min(1).describe('Registered channel type, e.g. "push" or "webhook".'),
  name: z.string().min(1).max(100),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
});
export const ChannelUpdate = ChannelCreate.omit({ type: true }).partial();
export const Channel = z.object({ id: z.string(), type: z.string(), name: z.string(), config: z.record(z.string(), z.unknown()), enabled: z.boolean(), created_at: ts });

// ---- webhook subscriptions
export const EVENT_TYPES = ['nag.started', 'nag.escalated', 'nag.resolved', 'nag.expired', 'proof.received', 'device.offline'] as const;
export const SubscriptionCreate = z.object({
  url: z.string().url(), secret: z.string().min(8).max(200).optional(),
  events: z.array(z.enum(EVENT_TYPES)).min(1).default([...EVENT_TYPES]), enabled: z.boolean().default(true),
});
export const SubscriptionUpdate = SubscriptionCreate.partial();
export const Subscription = z.object({ id: z.string(), url: z.string(), events: z.array(z.string()), enabled: z.boolean(), has_secret: z.boolean(), created_at: ts });

export const NagEvent = z.object({
  id: z.string(), type: z.enum(EVENT_TYPES), created_at: ts, account_id: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type NagEventT = z.infer<typeof NagEvent>;
