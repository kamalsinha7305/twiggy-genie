import { createApp } from './app.ts';
import { createContext } from './context.ts';
import { describeLlm, modelOrder } from './genie/llm.ts';
import { startSimulator } from './services/orders.ts';

const ctx = await createContext();
const stopSimulator = startSimulator(ctx);
const server = createApp(ctx).listen(ctx.config.port, () => {
  const llm = describeLlm(ctx.config);
  console.log(`Twiggy is up on http://localhost:${ctx.config.port} (MCP: /mcp, database: ${ctx.db.kind})`);
  console.log(llm.ready ? `Genie uses ${modelOrder(ctx.config).map((m) => `${m.provider}/${m.model}`).join(', then ')}` : `Genie is off: ${llm.problem}`);
});

const shutdown = () => {
  stopSimulator();
  server.close(() => void ctx.db.close().then(() => process.exit(0)));
  server.closeAllConnections();
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
