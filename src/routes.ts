import { z } from 'zod';
import * as S from './schemas.js';

/** The single source of truth for the HTTP API: used for validation, routing and the OpenAPI document. */
export type Auth = 'none' | 'account' | 'device';
export interface RouteDef {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;               // fastify style, e.g. /v1/items/:id
  id: string;                 // operationId == handler key
  tag: string;
  summary: string;
  description?: string;
  auth: Auth;
  body?: z.ZodType;
  query?: z.ZodObject<any>;
  status: number;             // success status
  response?: z.ZodType;       // omitted => 204 / stream
  contentType?: string;
}

const list = <T extends z.ZodType>(t: T) => z.object({ data: z.array(t) });
const limit = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100).optional() });

export const routes: RouteDef[] = [
  { method: 'GET', path: '/healthz', id: 'health', tag: 'meta', summary: 'Liveness check', auth: 'none', status: 200, response: z.object({ ok: z.boolean(), time: z.string() }) },

  { method: 'POST', path: '/v1/accounts', id: 'createAccount', tag: 'accounts', summary: 'Register an account', description: 'Returns the account and a bearer token.', auth: 'none', body: S.Credentials, status: 201, response: S.AccountWithToken },
  { method: 'POST', path: '/v1/auth/token', id: 'login', tag: 'accounts', summary: 'Sign in (email + password) and get a bearer token', auth: 'none', body: S.Credentials, status: 200, response: S.TokenResponse },
  { method: 'GET', path: '/v1/account', id: 'getAccount', tag: 'accounts', summary: 'Current account', auth: 'account', status: 200, response: S.Account },
  { method: 'GET', path: '/v1/api-keys', id: 'listApiKeys', tag: 'accounts', summary: 'List API keys', auth: 'account', status: 200, response: list(S.ApiKey) },
  { method: 'POST', path: '/v1/api-keys', id: 'createApiKey', tag: 'accounts', summary: 'Create an API key for an integration', auth: 'account', body: S.ApiKeyCreate, status: 201, response: S.ApiKeyCreated },
  { method: 'DELETE', path: '/v1/api-keys/:id', id: 'deleteApiKey', tag: 'accounts', summary: 'Revoke an API key', auth: 'account', status: 204 },

  { method: 'GET', path: '/v1/items', id: 'listItems', tag: 'items', summary: 'List items', auth: 'account', status: 200, response: list(S.Item) },
  { method: 'POST', path: '/v1/items', id: 'createItem', tag: 'items', summary: 'Create an item', auth: 'account', body: S.ItemCreate, status: 201, response: S.Item },
  { method: 'GET', path: '/v1/items/:id', id: 'getItem', tag: 'items', summary: 'Get an item', auth: 'account', status: 200, response: S.Item },
  { method: 'PATCH', path: '/v1/items/:id', id: 'updateItem', tag: 'items', summary: 'Update an item', auth: 'account', body: S.ItemUpdate, status: 200, response: S.Item },
  { method: 'DELETE', path: '/v1/items/:id', id: 'deleteItem', tag: 'items', summary: 'Delete an item (and its schedules)', auth: 'account', status: 204 },

  { method: 'GET', path: '/v1/devices', id: 'listDevices', tag: 'devices', summary: 'List devices (pucks)', auth: 'account', status: 200, response: list(S.Device) },
  { method: 'POST', path: '/v1/devices', id: 'createDevice', tag: 'devices', summary: 'Register a device and mint its token', description: 'The token is returned once. Provision it onto the puck together with the Wi-Fi credentials.', auth: 'account', body: S.DeviceCreate, status: 201, response: S.DeviceCreated },
  { method: 'GET', path: '/v1/devices/:id', id: 'getDevice', tag: 'devices', summary: 'Get a device', auth: 'account', status: 200, response: S.Device },
  { method: 'PATCH', path: '/v1/devices/:id', id: 'updateDevice', tag: 'devices', summary: 'Rename a device or change the item it watches', auth: 'account', body: S.DeviceUpdate, status: 200, response: S.Device },
  { method: 'POST', path: '/v1/devices/:id/token', id: 'rotateDeviceToken', tag: 'devices', summary: 'Replace the device token', auth: 'account', status: 200, response: S.TokenResponse },
  { method: 'DELETE', path: '/v1/devices/:id', id: 'deleteDevice', tag: 'devices', summary: 'Remove a device', auth: 'account', status: 204 },

  { method: 'GET', path: '/v1/schedules', id: 'listSchedules', tag: 'schedules', summary: 'List schedules', auth: 'account', query: z.object({ item_id: z.string().optional() }), status: 200, response: list(S.Schedule) },
  { method: 'POST', path: '/v1/schedules', id: 'createSchedule', tag: 'schedules', summary: 'Create a schedule', auth: 'account', body: S.ScheduleCreate, status: 201, response: S.Schedule },
  { method: 'GET', path: '/v1/schedules/:id', id: 'getSchedule', tag: 'schedules', summary: 'Get a schedule', auth: 'account', status: 200, response: S.Schedule },
  { method: 'PATCH', path: '/v1/schedules/:id', id: 'updateSchedule', tag: 'schedules', summary: 'Update a schedule', auth: 'account', body: S.ScheduleUpdate, status: 200, response: S.Schedule },
  { method: 'DELETE', path: '/v1/schedules/:id', id: 'deleteSchedule', tag: 'schedules', summary: 'Delete a schedule', auth: 'account', status: 204 },

  { method: 'POST', path: '/v1/proof', id: 'reportProof', tag: 'proof', summary: 'Report that a task was done (any source)', description: 'For Home Assistant, websites, scripts, AI tools. Resolves open nag sessions of the item immediately.', auth: 'account', body: S.ProofCreate, status: 201, response: S.ProofResult },
  { method: 'GET', path: '/v1/proof-events', id: 'listProofEvents', tag: 'proof', summary: 'List recorded events (device events and proof), newest first', auth: 'account', query: limit.extend({ item_id: z.string().optional() }), status: 200, response: list(S.ProofEvent) },
  { method: 'POST', path: '/v1/device/events', id: 'ingestDeviceEvents', tag: 'device', summary: 'Device ingestion: lifted / set_down / weight', description: 'Authenticated with the device token. Accepts batches so an offline puck can upload its backlog.', auth: 'device', body: S.DeviceEventsCreate, status: 202, response: S.DeviceEventsResult },

  { method: 'GET', path: '/v1/nag-sessions', id: 'listNagSessions', tag: 'nag-sessions', summary: 'List nag sessions, newest first', auth: 'account', query: limit.extend({ status: z.enum(['open', 'resolved', 'expired']).optional(), item_id: z.string().optional() }), status: 200, response: list(S.NagSession) },
  { method: 'GET', path: '/v1/nag-sessions/:id', id: 'getNagSession', tag: 'nag-sessions', summary: 'Get a nag session', auth: 'account', status: 200, response: S.NagSession },

  { method: 'GET', path: '/v1/channels', id: 'listChannels', tag: 'channels', summary: 'List notification channels', auth: 'account', status: 200, response: list(S.Channel) },
  { method: 'POST', path: '/v1/channels', id: 'createChannel', tag: 'channels', summary: 'Add a notification channel', description: 'Types shipped: `push` ({expo_push_token}) and `webhook` ({url, secret?, headers?}). Custom types can be registered in code.', auth: 'account', body: S.ChannelCreate, status: 201, response: S.Channel },
  { method: 'PATCH', path: '/v1/channels/:id', id: 'updateChannel', tag: 'channels', summary: 'Update a channel', auth: 'account', body: S.ChannelUpdate, status: 200, response: S.Channel },
  { method: 'DELETE', path: '/v1/channels/:id', id: 'deleteChannel', tag: 'channels', summary: 'Delete a channel', auth: 'account', status: 204 },
  { method: 'POST', path: '/v1/channels/:id/test', id: 'testChannel', tag: 'channels', summary: 'Send a test notification through a channel', auth: 'account', status: 200, response: z.object({ ok: z.boolean(), error: z.string().optional() }) },

  { method: 'GET', path: '/v1/webhook-subscriptions', id: 'listSubscriptions', tag: 'events', summary: 'List event webhook subscriptions', auth: 'account', status: 200, response: list(S.Subscription) },
  { method: 'POST', path: '/v1/webhook-subscriptions', id: 'createSubscription', tag: 'events', summary: 'Subscribe a URL to nag events', description: 'Deliveries are POSTed as JSON with `X-Nag-Signature: sha256=<hmac>` when a secret is set.', auth: 'account', body: S.SubscriptionCreate, status: 201, response: S.Subscription },
  { method: 'PATCH', path: '/v1/webhook-subscriptions/:id', id: 'updateSubscription', tag: 'events', summary: 'Update a subscription', auth: 'account', body: S.SubscriptionUpdate, status: 200, response: S.Subscription },
  { method: 'DELETE', path: '/v1/webhook-subscriptions/:id', id: 'deleteSubscription', tag: 'events', summary: 'Delete a subscription', auth: 'account', status: 204 },
  { method: 'GET', path: '/v1/events/stream', id: 'eventStream', tag: 'events', summary: 'Server-sent event stream of nag events', description: 'Each SSE message has `event: <type>` and a JSON `data:` payload (NagEvent).', auth: 'account', status: 200, contentType: 'text/event-stream' },
];
