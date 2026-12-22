import { z } from 'zod';
import { routes } from './routes.js';
import * as S from './schemas.js';

const js = (t: z.ZodType, io: 'input' | 'output' = 'output') => {
  const { $schema, ...rest } = z.toJSONSchema(t, { io, unrepresentable: 'any', target: 'draft-2020-12' }) as any;
  return rest;
};

export function buildOpenApi() {
  const paths: Record<string, any> = {};
  for (const r of routes) {
    const path = r.path.replace(/:(\w+)/g, '{$1}');
    const parameters: any[] = [...(r.path.match(/:(\w+)/g) ?? [])].map((p) => ({ name: p.slice(1), in: 'path', required: true, schema: { type: 'string' } }));
    if (r.query) {
      const q = js(r.query, 'input');
      for (const [name, schema] of Object.entries<any>(q.properties ?? {})) parameters.push({ name, in: 'query', required: (q.required ?? []).includes(name), schema });
    }
    const responses: Record<string, any> = {};
    if (r.contentType) responses[r.status] = { description: 'Stream', content: { [r.contentType]: { schema: { type: 'string' } } } };
    else if (r.response) responses[r.status] = { description: 'Success', content: { 'application/json': { schema: js(r.response) } } };
    else responses[r.status] = { description: 'No content' };
    if (r.auth !== 'none') responses['401'] = { $ref: '#/components/responses/Error' };
    if (r.path.includes(':id')) responses['404'] = { $ref: '#/components/responses/Error' };
    if (r.body) responses['400'] = { $ref: '#/components/responses/Error' };
    (paths[path] ??= {})[r.method.toLowerCase()] = {
      operationId: r.id, tags: [r.tag], summary: r.summary, ...(r.description ? { description: r.description } : {}),
      ...(r.auth === 'none' ? { security: [] } : { security: [{ [r.auth === 'device' ? 'deviceToken' : 'bearer']: [] }] }),
      ...(parameters.length ? { parameters } : {}),
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: js(r.body, 'input') } } } } : {}),
      responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'NAG API', version: '1.0.0',
      description: 'NAG pesters a person with escalating notifications until a sensor (or an integration) proves they did a thing.\n\nAll resources live under `/v1`. Lists are `{data: [...]}`. Errors are `{error: {code, message, details?}}`. Timestamps are ISO-8601 UTC.',
    },
    servers: [{ url: 'http://localhost:8787' }],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Account token from POST /v1/accounts, /v1/auth/token or /v1/api-keys.' },
        deviceToken: { type: 'http', scheme: 'bearer', description: 'Per-device token returned once by POST /v1/devices.' },
      },
      responses: { Error: { description: 'Error', content: { 'application/json': { schema: js(S.Error_) } } } },
      schemas: { NagEvent: js(S.NagEvent), NagNotification: {
        type: 'object', description: 'Payload given to notification channels (webhook channel wraps it as {type:"nag.notification", notification}).',
        properties: Object.fromEntries(['session_id', 'schedule_id', 'schedule_name', 'item_id', 'item_name', 'due_at', 'reason', 'title', 'message'].map((k) => [k, { type: 'string' }])),
      } },
    },
    security: [{ bearer: [] }],
    paths,
  };
}
