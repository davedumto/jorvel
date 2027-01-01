import { createClient } from '@libsql/client';

let client;

// The Turso database in production, a local file in development and tests.
export function getDb() {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error('TURSO_DATABASE_URL is not set');
  client ??= createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  return client;
}
