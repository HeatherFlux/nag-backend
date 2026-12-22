# Writing a notification channel

A channel turns one NAG notification into a delivery somewhere: a push, an SMS through *your* provider, a Discord
message, a Home Assistant service call… NAG ships `push` (Expo → APNs/FCM) and `webhook`. **NAG does not bundle an
SMS service** – text messages are bring-your-own, either through the `webhook` channel pointed at a small bridge
(Twilio, a GSM modem, Home Assistant `notify.*`…) or through a custom channel as below.

## Option A – no code: the webhook channel

```bash
curl -X POST $NAG/v1/channels -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
  "type": "webhook", "name": "my-sms-bridge",
  "config": { "url": "https://example.com/nag-hook", "secret": "at-least-8-chars" }
}'
```

Every notification is POSTed as JSON:

```json
{ "type": "nag.notification",
  "notification": { "session_id": "nag_…", "item_name": "Blood pressure pills", "level": 3, "next_in_s": 294,
                    "reason": "no_proof", "title": "NAG #3: Blood pressure pills", "message": "…", "also": [] } }
```

With a `secret`, the header `X-Nag-Signature: sha256=<hex hmac of the raw body>` is set. Return any 2xx. A non-2xx or
timeout is recorded as a failed delivery; escalation continues regardless.

## Option B – a code channel (the interface)

```ts
import type { NotificationChannel } from './channels.js';

export const discordChannel: NotificationChannel = {
  type: 'discord',
  validateConfig(config) {                    // throw on bad input -> API returns 400 invalid_channel_config
    return z.object({ webhook_url: z.string().url() }).parse(config);
  },
  async send(n, config, ctx) {                // throw to signal failure
    const r = await ctx.fetch((config as any).webhook_url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: `**${n.title}**\n${n.message}` }),
    });
    if (!r.ok) throw new Error(`discord ${r.status}`);
  },
};
```

Register it when building the context (see `src/server.ts`):

```ts
const ctx = createContext(config, { channels: [discordChannel] });
```

Users then create instances with `POST /v1/channels {"type":"discord","name":"…","config":{…}}`; the `nag-sdk`
has `client.channels.create(...)`. Rules of the road:

* `send` should be idempotent-ish and finish within ~10 s; do your own `AbortSignal.timeout`.
* Never throw away the failure: throw, and NAG records it in `deliveries` and keeps escalating.
* Use `n.level` and `n.next_in_s` to escalate your medium (e.g. SMS only from level 3).
* Don't store secrets anywhere but the channel `config` (it is stored in the server database).

The `NagNotification` shape is defined in `src/channels.ts` and mirrored in ARCHITECTURE.md.
