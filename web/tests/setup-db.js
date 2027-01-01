import { rm } from 'node:fs/promises';
import { createLocalDb } from '../scripts/local-db.mjs';
import { TEST_DB } from '../playwright.config.js';

export default async function setup() {
  await rm(TEST_DB.replace('file:', ''), { force: true });
  await createLocalDb(TEST_DB);
}
