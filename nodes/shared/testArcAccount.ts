/**
 * The Arc account's connection test: the RPC URL must answer on the chosen network, and a
 * WebSocket URL the owner set must open. It sends no address and no key.
 */
import { sleep } from 'n8n-workflow';
import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IDataObject,
	IHttpRequestOptions,
	INodeCredentialTestResult,
} from 'n8n-workflow';

import { attempt, createRpcClient } from '../../src/core/rpc';
import { arcConnection, rpcTransport } from './arcConnection';

export const SOCKET_TIMEOUT_MS = 10_000;

/** A test answers a person who is waiting, so it retries once and no more. */
const TEST_RETRIES = { headRetries: 1, backoffRetries: 1 };

function failed(message: string): INodeCredentialTestResult {
	return { status: 'Error', message };
}

/** `fetch` says only "fetch failed"; the reason is in the error's cause. */
function reason(error: unknown): Error {
	const { cause, message } = error as {
		cause?: { message?: string; code?: string };
		message: string;
	};
	return new Error(cause?.message || cause?.code || message);
}

/**
 * n8n gives a credential test only its deprecated request helper, which n8n's verification scanner
 * rejects. The test therefore uses Node's own client, which does not use a proxy set for n8n.
 */
async function httpRequest({ url, body, timeout }: IHttpRequestOptions) {
	const sent = await attempt(async () => {
		const target = new URL(url);
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (target.username !== '' || target.password !== '') {
			// n8n's request helper accepts a login in the URL; `fetch` refuses it.
			const login = `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`;
			headers.authorization = `Basic ${Buffer.from(login).toString('base64')}`;
			target.username = '';
			target.password = '';
		}
		const response = await fetch(target, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeout as number),
		});
		return { statusCode: response.status, text: await response.text() };
	});
	if (!sent.ok) throw reason(sent.error);

	const { statusCode, text } = sent.value;
	const parsed = await attempt(async () => JSON.parse(text) as unknown);
	return { statusCode, body: parsed.ok ? parsed.value : text };
}

/** Returns why the socket did not open, or nothing when it did. */
async function socketProblem(url: string): Promise<string | undefined> {
	const opened = await attempt(async () => {
		const socket = new WebSocket(url);
		const outcome = await Promise.race([
			new Promise<string | undefined>((resolve) => {
				socket.onopen = () => resolve(undefined);
				socket.onerror = () => resolve('the connection failed');
				socket.onclose = () => resolve('the connection closed');
			}),
			sleep(SOCKET_TIMEOUT_MS).then(() => `no answer in ${SOCKET_TIMEOUT_MS / 1000} seconds`),
		]);
		socket.close();
		return outcome;
	});
	return opened.ok ? opened.value : (opened.error as Error).message;
}

export async function testArcAccount(
	this: ICredentialTestFunctions,
	credential: ICredentialsDecrypted,
): Promise<INodeCredentialTestResult> {
	const data = (credential.data ?? {}) as IDataObject;
	const read = await attempt(async () => arcConnection(data));
	if (!read.ok) return failed((read.error as Error).message);
	const { network, networkName, rpcUrl, wsUrl } = read.value;

	const client = createRpcClient({
		transport: rpcTransport(httpRequest, rpcUrl),
		sleep,
		retry: TEST_RETRIES,
	});
	const chain = await attempt(() => client.chainId());
	if (!chain.ok) return failed(`Could not use the RPC URL: ${(chain.error as Error).message}`);
	if (chain.value !== BigInt(network.chainId)) {
		return failed(
			`The RPC URL is on chain ${chain.value}, not Arc ${networkName} (${network.chainId}).`,
		);
	}

	const connected = `Connected to Arc ${networkName} (chain ${network.chainId}).`;
	if (typeof data.wsUrl !== 'string' || data.wsUrl.trim() === '') {
		return { status: 'OK', message: connected };
	}
	if (typeof WebSocket === 'undefined') {
		return {
			status: 'OK',
			message: `${connected} The WebSocket URL was not checked: this Node.js has no WebSocket client.`,
		};
	}
	const problem = await socketProblem(wsUrl);
	if (problem !== undefined) return failed(`Could not open the WebSocket URL: ${problem}.`);
	return { status: 'OK', message: connected };
}
