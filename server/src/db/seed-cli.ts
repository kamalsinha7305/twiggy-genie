import { loadConfig } from '../config.ts';
import { openDb } from './client.ts';
import { migrate, seed } from './seed.ts';

const config = loadConfig();
const db = await openDb({ url: config.databaseUrl, dataDir: config.dataDir });
await migrate(db);
const n = await seed(db, config.datasetDir);
console.log(`Seeded ${n.restaurants} restaurants and ${n.dishes} dishes into ${db.kind}. Screened ${n.flagged} descriptions.`);
await db.close();
