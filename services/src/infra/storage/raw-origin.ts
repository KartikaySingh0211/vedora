import { eq } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import { upload_sessions } from '../../database/schema';

export type RawOrigin = { backend: 'local' | 'r2'; bucket: string };

export function isRawKey(key: string) {
  return /^raw[/\\_]/i.test(key);
}

// Local filenames flatten separators. Never accept the flattened spelling,
// alternate separators, case aliases, or a different split of the same key.
export function canonicalRawKey(key: string) {
  return /^raw\/(?:[a-z0-9.-]+\/)?[a-z0-9-]+\.mp4$/.test(key);
}

export async function rawOrigin(
  db: DrizzleDb | undefined,
  key: string,
): Promise<RawOrigin | undefined> {
  if (!isRawKey(key)) return undefined;
  if (!canonicalRawKey(key)) throw new Error('Invalid raw key');
  if (!db) throw new Error('Missing storage database');
  const rows = await db
    .select({
      backend: upload_sessions.backend,
      bucket: upload_sessions.bucket,
      object_key: upload_sessions.object_key,
    })
    .from(upload_sessions)
    .where(eq(upload_sessions.object_key, key))
    .limit(2);
  // Preserve unbound legacy reads. A missing session for a generated
  // UUID key must never re-enable cross-provider fallback.
  if (
    !rows.length &&
    !/^raw\/(?:local|r2)\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.mp4$/.test(
      key,
    )
  )
    return undefined;
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row.object_key !== key ||
    !row.bucket ||
    (row.backend !== 'local' && row.backend !== 'r2') ||
    (row.backend === 'local' && row.bucket !== 'vedora-local')
  )
    throw new Error('Ambiguous upload identity');
  return { backend: row.backend, bucket: row.bucket };
}
