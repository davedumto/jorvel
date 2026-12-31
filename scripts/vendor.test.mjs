import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { bundleNoble, OUTPUT } from './vendor/noble.mjs';

describe('the vendored @noble bundle', () => {
	it('is exactly what the pinned libraries build to; run `npm run vendor` if not', async () => {
		expect(await bundleNoble()).toBe(readFileSync(OUTPUT, 'utf8'));
	});

	it('pins both libraries to an exact version', () => {
		const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		expect(manifest.devDependencies['@noble/curves']).toBe('1.9.7');
		expect(manifest.devDependencies['@noble/hashes']).toBe('1.8.0');
		expect(manifest.dependencies).toBeUndefined();
	});

	it('asks for no module and no random source', () => {
		const code = readFileSync(OUTPUT, 'utf8');
		expect(code).not.toMatch(/\brequire\(|^import |globalThis|node:crypto/m);
	});
});
