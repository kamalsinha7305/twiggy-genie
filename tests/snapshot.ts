import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { TestProject } from 'vitest/node';
import { fromPglite } from '../server/src/db/client.ts';
import { migrate, seed } from '../server/src/db/seed.ts';

declare module 'vitest' {
  export interface ProvidedContext { dbSnapshot: string }
}

/** Migrates and seeds once per run. Every test file then starts from its own copy, in 0.2 s instead of 2 s. */
export default async function setup(project: TestProject) {
  const dir = mkdtempSync(path.join(tmpdir(), 'twiggy-test-'));
  const lite = await PGlite.create();
  const db = fromPglite(lite);
  await migrate(db);
  await seed(db, fileURLToPath(new URL('../twiggy_genie_v1', import.meta.url)));
  const file = path.join(dir, 'db.tar');
  writeFileSync(file, Buffer.from(await (await lite.dumpDataDir('none')).arrayBuffer()));
  await db.close();
  project.provide('dbSnapshot', file);
  return () => rmSync(dir, { recursive: true, force: true });
}
