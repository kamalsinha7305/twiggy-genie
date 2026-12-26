import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { Router, type Request, type Response } from 'express';
import type { Ctx } from '../context.ts';
import { authenticate } from '../services/auth.ts';
import { createMcpServer } from './server.ts';

const rpcError = (res: Response, status: number, code: number, message: string) =>
  void res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

/**
 * Streamable HTTP, stateless: each POST carries its own bearer token and gets its own server, so there
 * is no session to hijack or lose on a restart. Only the Authorization header counts here, never a cookie.
 */
export function mcpRouter(ctx: Ctx) {
  const router = Router();
  router.use((req, res, next) => {
    // Safe to open to any origin because cookies are ignored. Browser-based MCP clients need it.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
    if (req.method === 'OPTIONS') return void res.status(204).end();
    next();
  });

  router.post('/', async (req: Request, res: Response, next) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const auth = token ? await authenticate(ctx, token) : null;
    if (!auth) {
      res.setHeader('WWW-Authenticate', `Bearer realm="twiggy"${token ? ', error="invalid_token"' : ''}`);
      return rpcError(res, 401, -32001, 'Unauthorized: send "Authorization: Bearer <token>". See the README for how to get one.');
    }
    res.locals.userId = auth.userId;
    next();
  }, express.json({ limit: '256kb' }), async (req, res) => {
    const server = createMcpServer(ctx, res.locals.userId as string);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport as never);
    await transport.handleRequest(req, res, req.body);
  });

  // No server-initiated stream and no sessions, so GET and DELETE have nothing to do.
  router.all('/', (_req, res) => {
    res.setHeader('Allow', 'POST, OPTIONS');
    rpcError(res, 405, -32000, 'Method not allowed. This server is stateless: use POST.');
  });
  return router;
}
