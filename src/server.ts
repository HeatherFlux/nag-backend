import { loadConfig } from './config.js';
import { createContext } from './context.js';

const config = loadConfig();
const ctx = createContext(config);
await ctx.app.listen({ port: config.port, host: config.host });
ctx.start();
console.log(`NAG backend listening on ${config.host}:${config.port} (db: ${config.dbPath})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, async () => { ctx.stop(); await ctx.app.close(); process.exit(0); });
