import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { ROOT } from './config.ts';
import type { Ctx } from './context.ts';
import { apiRouter, errorHandler } from './http/api.ts';
import { mcpRouter } from './mcp/route.ts';

export function createApp(ctx: Ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // one proxy (Render, Railway, Fly) in front: needed for rate limits and secure cookies
  app.use(helmet({
    contentSecurityPolicy: { directives: { 'script-src': ["'self'"], 'style-src': ["'self'", "'unsafe-inline'"], 'img-src': ["'self'", 'data:'],
      'upgrade-insecure-requests': ctx.config.production ? [] : null } },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }));

  app.get('/healthz', async (_req, res) => {
    await ctx.db.query('SELECT 1');
    // Render sets the commit, so a check can tell which version is live.
    res.json({ ok: true, db: ctx.db.kind, commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) });
  });
  app.use('/mcp', mcpRouter(ctx));
  app.use('/api', apiRouter(ctx));

  const web = path.join(ROOT, 'web', 'dist');
  if (existsSync(web)) {
    app.use(express.static(web, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/(api|mcp)).*/, (_req, res) => res.sendFile(path.join(web, 'index.html')));
  }
  app.use(errorHandler);
  return app;
}
