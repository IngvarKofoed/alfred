import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import * as schema from './schema.js';

const migrationsFolder = resolve(import.meta.dirname, '../../drizzle');

/**
 * Postgres when DATABASE_URL is set (Docker Compose), otherwise an embedded
 * PGlite database in <repo>/data/pglite (or PGLITE_DIR) for local development.
 */
async function connect() {
  const url = process.env.DATABASE_URL;
  if (url) {
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { migrate } = await import('drizzle-orm/node-postgres/migrator');
    const db = drizzle(url, { schema });
    await migrate(db, { migrationsFolder });
    return db;
  }
  const { drizzle } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  // PGLITE_DIR redirects it, e.g. to a scratch copy or `memory://` for tests.
  const dataDir = process.env.PGLITE_DIR || resolve(import.meta.dirname, '../../../data/pglite');
  if (!dataDir.includes('://')) mkdirSync(dataDir, { recursive: true });
  const db = drizzle(dataDir, { schema });
  await migrate(db, { migrationsFolder });
  // Both drivers expose the same query API; type as the Postgres one.
  return db as unknown as Awaited<ReturnType<typeof import('drizzle-orm/node-postgres').drizzle<typeof schema>>>;
}

export const db = await connect();
