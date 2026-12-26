import { EventEmitter } from 'node:events';
import { loadConfig, type Config } from './config.ts';
import { openDb, type Db } from './db/client.ts';
import { prepareDatabase } from './db/seed.ts';

/** Everything a service needs. Passed explicitly so tests can run isolated instances side by side. */
export interface Ctx {
  config: Config;
  db: Db;
  /** In-process events: `order:<userId>` and `cart:<userId>`. */
  bus: EventEmitter;
}

export async function createContext(overrides: Partial<Config> = {}, existing?: Db): Promise<Ctx> {
  const config = { ...loadConfig(), ...overrides };
  const db = existing ?? (await openDb({ url: config.databaseUrl, dataDir: config.dataDir }));
  const seeded = await prepareDatabase(db, config.datasetDir);
  if (seeded) console.log(`[seed] ${seeded.restaurants} restaurants, ${seeded.dishes} dishes, ${seeded.flagged} descriptions screened`);
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  return { config, db, bus };
}
