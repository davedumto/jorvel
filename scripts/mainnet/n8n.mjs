// Development only: a throwaway n8n in Docker with the built package installed. Its data, which
// holds the demo's keys encrypted, is in a private temporary directory that stop() deletes.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sleep } from './package.mjs';
import { unflatten } from './plan.mjs';

const NAME = 'jorvel-demo';
const BROWSER = 'jorvel-demo';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' });

/** Puts the package in n8n's folder for community nodes, as installing it would. */
function install(repo, home) {
	const pack = mkdtempSync(join(tmpdir(), 'jorvel-pack-'));
	try {
		execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', pack], {
			cwd: repo,
			stdio: 'pipe',
		});
		execFileSync('tar', ['-xzf', join(pack, readdirSync(pack)[0]), '-C', pack]);
		const target = join(home, 'nodes', 'node_modules');
		mkdirSync(target, { recursive: true });
		cpSync(join(pack, 'package'), join(target, 'n8n-nodes-jorvel'), { recursive: true });
	} finally {
		rmSync(pack, { recursive: true, force: true });
	}
}

export async function startN8n({ version, port, repo }) {
	const base = `http://127.0.0.1:${port}`;
	const owner = {
		email: 'owner@example.com',
		firstName: 'Demo',
		lastName: 'Owner',
		password: `Demo-${randomBytes(9).toString('base64url')}1`,
	};
	const cookies = new Map();
	const home = mkdtempSync(join(tmpdir(), 'jorvel-n8n-'));
	const stop = () => {
		try {
			docker('rm', '-f', NAME);
		} catch {
			// There was no container.
		}
		rmSync(home, { recursive: true, force: true });
	};

	async function request(method, path, body, timeout = 60_000) {
		const response = await fetch(base + path, {
			method,
			headers: {
				'browser-id': BROWSER,
				...(cookies.size > 0
					? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
					: {}),
				...(body === undefined ? {} : { 'content-type': 'application/json' }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(timeout),
		});
		for (const cookie of response.headers.getSetCookie()) {
			const [name, ...value] = cookie.split(';')[0].split('=');
			cookies.set(name, value.join('='));
		}
		return { status: response.status, text: await response.text() };
	}

	/** A request to n8n's own API. The answer is not repeated on failure: it can echo a credential. */
	async function api(method, path, body) {
		const { status, text } = await request(method, path, body);
		if (status !== 200) throw new Error(`n8n answered ${method} ${path} with HTTP ${status}.`);
		const answer = JSON.parse(text);
		return answer?.data ?? answer;
	}

	async function start() {
		install(repo, home);
		try {
			docker('rm', '-f', NAME);
		} catch {
			// There was no container.
		}
		const env = [
			`WEBHOOK_URL=${base}/`,
			'N8N_DIAGNOSTICS_ENABLED=false',
			'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
			'N8N_TEMPLATES_ENABLED=false',
			'N8N_PERSONALIZATION_ENABLED=false',
			'N8N_SECURE_COOKIE=false',
		];
		docker(
			...['run', '-d', '--name', NAME, '-p', `127.0.0.1:${port}:5678`],
			...['-v', `${home}:/home/node/.n8n`, ...env.flatMap((entry) => ['-e', entry])],
			`n8nio/n8n:${version}`,
		);
		for (let attempt = 0; ; attempt += 1) {
			const ready = await request('GET', '/healthz/readiness', undefined, 5_000)
				.then(async (health) => health.status === 200 && (await request('GET', '/rest/settings')))
				.catch(() => false);
			if (ready && ready.status === 200) break;
			if (attempt > 180) throw new Error('n8n did not become ready.');
			await sleep(1_000);
		}
		for (let attempt = 0; ; attempt += 1) {
			const { status } = await request('POST', '/rest/owner/setup', owner);
			if (status === 200) return;
			if (status !== 404 || attempt > 60) throw new Error(`Owner setup: HTTP ${status}.`);
			await sleep(1_000);
		}
	}

	async function activate(id) {
		const { versionId } = await api('GET', `/rest/workflows/${id}`);
		const attempts = [
			['POST', `/rest/workflows/${id}/activate`, { versionId }],
			['PATCH', `/rest/workflows/${id}`, { active: true, versionId }],
		];
		let last;
		for (const [method, path, body] of attempts) {
			const { status, text } = await request(method, path, body);
			const workflow = status === 200 ? JSON.parse(text).data : undefined;
			if (workflow?.active || workflow?.activeVersionId) return;
			last = `HTTP ${status}: ${text.slice(0, 300)}`;
		}
		throw new Error(`Could not publish the workflow. ${last}`);
	}

	try {
		await start();
	} catch (error) {
		stop();
		throw error;
	}

	return {
		url: base,
		owner,
		stop,
		/** Returns the credential's ID and name. The key goes in and nothing of it is printed. */
		async credential(name, data) {
			const { id } = await api('POST', '/rest/credentials', { name, type: 'arcAccountApi', data });
			return { id, name };
		},
		async publish(name, nodes, connections) {
			const { id } = await api('POST', '/rest/workflows', {
				name,
				nodes,
				connections,
				active: false,
				settings: {},
			});
			await activate(id);
			return id;
		},
		/** Calls a production webhook. n8n registers one a few seconds after publishing. */
		async webhook(path, body, headers) {
			for (let attempt = 0; ; attempt += 1) {
				const response = await fetch(`${base}/webhook/${path}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', ...headers },
					body: JSON.stringify(body ?? {}),
					signal: AbortSignal.timeout(400_000),
				});
				const text = await response.text();
				if (response.status === 404 && attempt < 20) {
					await sleep(1_000);
					continue;
				}
				return { status: response.status, text };
			}
		},
		/** The runs of a workflow, as the first output of each node that ran. */
		async runs(workflowId) {
			const filter = encodeURIComponent(JSON.stringify({ workflowId }));
			const found = await api('GET', `/rest/executions?limit=50&filter=${filter}`);
			const runs = [];
			for (const { id, status } of found.results ?? found) {
				if (status === 'new' || status === 'running') continue;
				const detail = await api('GET', `/rest/executions/${id}`);
				const data = typeof detail.data === 'string' ? unflatten(detail.data) : detail.data;
				const ran = data?.resultData?.runData ?? {};
				const outputs = Object.fromEntries(
					Object.entries(ran).map(([node, [first]]) => [node, first?.data?.main?.[0]?.[0]?.json]),
				);
				runs.push({ id, status, outputs });
			}
			return runs;
		},
		logs: () =>
			docker('logs', '--tail', '200', NAME)
				.split('\n')
				.filter((line) => /jorvel|arc |error|warn/i.test(line))
				.slice(-20)
				.join('\n'),
	};
}
