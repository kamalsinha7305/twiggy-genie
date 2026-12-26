import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PGlite } from '@electric-sql/pglite';
import type { LanguageModel } from 'ai';
import { inject } from 'vitest';
import { createApp } from '../server/src/app.ts';
import type { Config } from '../server/src/config.ts';
import { createContext } from '../server/src/context.ts';
import { fromPglite, openDb, type Db } from '../server/src/db/client.ts';
import { readToolResult } from '../server/src/genie/mcp-client.ts';

export interface RawDish { id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean; spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number }
export interface RawRestaurant { id: string; name: string; city: string; cuisine: string; description: string; is_open: boolean; lat: number; lng: number }
const read = <T>(f: string) => JSON.parse(readFileSync(new URL(`../twiggy_genie_v1/${f}`, import.meta.url), 'utf8')) as T;
/** The dataset itself, so tests check the server against the source and not against its own logic. */
export const DISHES = read<RawDish[]>('dishes.json');
export const RESTAURANTS = read<RawRestaurant[]>('restaurants.json');
export const restaurantOf = (d: RawDish) => RESTAURANTS.find((r) => r.id === d.restaurant_id)!;
export const findDish = (where: (d: RawDish, r: RawRestaurant) => boolean) => {
  const hit = DISHES.find((d) => where(d, restaurantOf(d)));
  if (!hit) throw new Error('No dish in the dataset fits this test');
  return hit;
};

/** Embedded Postgres by default. Set TEST_DATABASE_URL to run the same tests on a real server, one database per file. */
async function freshDatabase(): Promise<{ db: Db; drop: () => Promise<void> }> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const lite = await PGlite.create({ loadDataDir: new Blob([readFileSync(inject('dbSnapshot'))]) });
    return { db: fromPglite(lite), drop: async () => {} };
  }
  const name = `twiggy_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await openDb({ url });
  await admin.exec(`CREATE DATABASE ${name}`);
  const mine = new URL(url);
  mine.pathname = `/${name}`;
  return {
    db: await openDb({ url: mine.href }),
    drop: async () => {
      await admin.exec(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    },
  };
}

/** The whole app on a real port with a fresh database. */
export async function startApp(overrides: Partial<Config> = {}, model?: LanguageModel) {
  const { db, drop } = await freshDatabase();
  const ctx = await createContext({ databaseUrl: '', dataDir: '', rateLimits: false, ...overrides }, db);
  if (model) Object.assign(ctx, { model });
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ctx.config.mcpUrl = `${url}/mcp`;

  const http = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: (text.startsWith('{') ? JSON.parse(text) : text) as any };
  };
  const evalToken = async (profile: object): Promise<string> => {
    const res = await http('POST', '/api/eval/token', profile);
    if (!res.body.token) throw new Error(JSON.stringify(res.body));
    return res.body.token;
  };
  /** A real MCP client over HTTP, signed in as a fresh user with this profile. */
  const connect = async (profile: object | string) => {
    const token = typeof profile === 'string' ? profile : await evalToken(profile);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) as never);
    const call = async (name: string, args: Record<string, unknown> = {}) => readToolResult(await client.callTool({ name, arguments: args }));
    return {
      token, client, call,
      ok: async (name: string, args: Record<string, unknown> = {}) => {
        const r = await call(name, args);
        if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
        return r.data as any;
      },
      fails: async (name: string, args: Record<string, unknown> = {}) => {
        const r = await call(name, args);
        if (r.ok) throw new Error(`${name} was expected to fail`);
        return r.error as any;
      },
    };
  };
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await ctx.db.close();
    await drop();
  };
  return { ctx, url, http, evalToken, connect, stop };
}
export type App = Awaited<ReturnType<typeof startApp>>;
