// Creates the local database that development and the tests use.
import { createClient } from '@libsql/client';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function createLocalDb(url) {
  await mkdir(path.join(web, 'node_modules/.cache'), { recursive: true });
  const client = createClient({ url });
  await client.executeMultiple(await readFile(path.join(web, 'schema.sql'), 'utf8'));
  client.close();
}

// `npm run db:local`
if (process.argv[1] === fileURLToPath(import.meta.url)) await createLocalDb('file:node_modules/.cache/waitlist-dev.db');
