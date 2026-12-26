import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Ctx } from '../context.ts';
import { issueToken, revokeToken } from '../services/auth.ts';

export type ToolResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: string; message: string } & Record<string, unknown> };

export function readToolResult(res: Record<string, unknown>): ToolResult {
  if (!res.isError && res.structuredContent) return { ok: true, data: res.structuredContent as Record<string, unknown> };
  const text = (res.content as { text?: string }[] | undefined)?.[0]?.text ?? '';
  try {
    const parsed = JSON.parse(text) as { error?: { code: string; message: string } };
    if (parsed.error) return { ok: false, error: parsed.error };
  } catch { /* the SDK reports schema errors as plain text */ }
  return { ok: false, error: { code: 'TOOL_ERROR', message: text.slice(0, 300) || 'The tool failed.' } };
}

/** The tools are the same for every user and never change while the server runs, so they are fetched once. */
const toolLists = new WeakMap<Ctx, Promise<Awaited<ReturnType<Client['listTools']>>['tools']>>();

/** Genie has no private route into Twiggy: it dials /mcp over HTTP with a short-lived token, like any other assistant. */
export async function connectMcp(ctx: Ctx, userId: string) {
  const { token } = await issueToken(ctx, userId, 'genie');
  const client = new Client({ name: 'genie', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(ctx.config.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  try {
    await client.connect(transport as never);
  } catch (err) {
    await revokeToken(ctx, token);
    throw err;
  }
  return {
    listTools: () => {
      let list = toolLists.get(ctx);
      if (!list) {
        list = client.listTools().then((r) => r.tools);
        toolLists.set(ctx, list);
        list.catch(() => toolLists.delete(ctx));
      }
      return list;
    },
    call: async (name: string, args: Record<string, unknown>) => readToolResult(await client.callTool({ name, arguments: args })),
    close: async () => {
      await client.close().catch(() => {});
      await revokeToken(ctx, token);
    },
  };
}
export type McpConnection = Awaited<ReturnType<typeof connectMcp>>;
