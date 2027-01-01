// Checks what would be published: no runtime dependencies, no node_modules, and every node and
// credential loads from the tarball with nothing but n8n-workflow beside it. Run after a build.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'jorvel-package-'));
const fail = (message) => {
	rmSync(scratch, { recursive: true, force: true });
	console.error(`check-package: ${message}`);
	process.exit(1);
};

const [packed] = JSON.parse(
	execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore'],
	}),
);
const files = packed.files.map((file) => file.path);
const stray = files.filter((file) => file.split('/').includes('node_modules'));
if (stray.length > 0) fail(`the tarball holds node_modules: ${stray.slice(0, 3).join(', ')}`);
// The build copies every picture in the repository into dist/, the website's too.
const website = files.filter((file) => file.startsWith('dist/web/'));
if (website.length > 0) fail(`the tarball holds the website: ${website.slice(0, 3).join(', ')}`);

execFileSync('tar', ['-xzf', join(scratch, packed.filename), '-C', scratch]);
const installed = join(scratch, 'package');
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies']) {
	if (manifest[field] !== undefined) fail(`package.json has "${field}"`);
}

// Every module the built code asks for is its own file, n8n-workflow, or Node's crypto, which is
// part of Node and on the list of modules that n8n's scanner allows.
const PROVIDED = ['n8n-workflow', 'node:crypto'];
for (const file of files.filter((name) => name.startsWith('dist/') && name.endsWith('.js'))) {
	const code = readFileSync(join(installed, file), 'utf8');
	for (const [, wanted] of code.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
		if (!wanted.startsWith('.') && !PROVIDED.includes(wanted)) fail(`${file} requires ${wanted}`);
	}
}

// Load them as n8n would, with n8n-workflow the only package in reach.
mkdirSync(join(installed, 'node_modules'));
symlinkSync(
	join(root, 'node_modules', 'n8n-workflow'),
	join(installed, 'node_modules', 'n8n-workflow'),
);
const load = createRequire(join(installed, 'package.json'));
const entries = [...manifest.n8n.credentials, ...manifest.n8n.nodes];
for (const entry of entries) {
	const loaded = load(`./${entry}`);
	const [Type] = Object.values(loaded);
	if (typeof Type !== 'function') fail(`${entry} exports no class`);
	new Type();
}
rmSync(scratch, { recursive: true, force: true });
console.log(
	`check-package: ${files.length} files, no node_modules, no dependencies; ${entries.length} entries load`,
);
