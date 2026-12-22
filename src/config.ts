export interface Config {
  port: number; host: string; dbPath: string; tickMs: number; offlineAfterS: number;
  expoPushEndpoint: string; expoAccessToken?: string; allowRegistration: boolean;
}
export function loadConfig(env = process.env): Config {
  return {
    port: Number(env.PORT ?? 8787), host: env.HOST ?? '0.0.0.0', dbPath: env.NAG_DB_PATH ?? './data/nag.db',
    tickMs: Number(env.NAG_TICK_MS ?? 5000), offlineAfterS: Number(env.NAG_OFFLINE_AFTER_S ?? 600),
    expoPushEndpoint: env.EXPO_PUSH_ENDPOINT ?? 'https://exp.host/--/api/v2/push/send',
    expoAccessToken: env.EXPO_ACCESS_TOKEN || undefined,
    allowRegistration: (env.NAG_ALLOW_REGISTRATION ?? 'true') !== 'false',
  };
}
