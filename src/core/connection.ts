/**
 * Turns the Arc account credential into the endpoints to use, and a request helper into transports.
 * The helper is n8n's, described here by the part of it that is used: core imports nothing from n8n.
 */
import { NETWORKS } from './network';
import type { Network, NetworkName } from './network';
import { attempt, RpcTimeoutError } from './rpc';
import type { RpcTransport } from './rpc';

export interface ArcConnection {
	readonly networkName: NetworkName;
	readonly network: Network;
	readonly rpcUrl: string;
	readonly wsUrl: string;
}

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * An empty URL means the public Arc endpoint. A custom RPC URL with no WebSocket URL uses the same
 * address with ws:// or wss://, so that the two never point at different providers.
 */
export function arcConnection(credential: Readonly<Record<string, unknown>>): ArcConnection {
	const networkName = credential.network as NetworkName;
	const network = NETWORKS[networkName];
	if (network === undefined) throw new Error(`Unknown network: "${String(credential.network)}".`);

	const customRpc = text(credential.rpcUrl);
	const customWs = text(credential.wsUrl);
	if (customRpc !== '' && !/^https?:\/\//i.test(customRpc)) {
		throw new Error('The RPC URL must start with https:// or http://.');
	}
	if (customWs !== '' && !/^wss?:\/\//i.test(customWs)) {
		throw new Error('The WebSocket URL must start with wss:// or ws://.');
	}
	return {
		networkName,
		network,
		rpcUrl: customRpc || network.rpcUrl,
		wsUrl: customWs || (customRpc ? customRpc.replace(/^http/i, 'ws') : network.wsUrl),
	};
}

/** Why the RPC endpoint cannot be used for the chosen network, or undefined when it can. */
export function chainProblem(chainId: bigint, connection: ArcConnection): string | undefined {
	const { networkName, network } = connection;
	if (chainId === BigInt(network.chainId)) return undefined;
	return `The RPC endpoint is on chain ${chainId}, not Arc ${networkName} (${network.chainId}).`;
}

export const REQUEST_TIMEOUT_MS = 15_000;

function isTimeout(error: unknown): boolean {
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
	return (
		code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout|timed out/i.test(String(message))
	);
}

/** What is asked of n8n's request helper. */
export interface HttpRequestOptions {
	method: 'GET' | 'POST';
	url: string;
	body?: object;
	json: boolean;
	timeout: number;
	returnFullResponse: boolean;
	ignoreHttpStatusErrors: boolean;
}

export type HttpRequestHelper = (options: HttpRequestOptions) => Promise<unknown>;

/** n8n's request helper, resolving on every HTTP status. A timeout is an RpcTimeoutError. */
export function httpTransport(httpRequest: HttpRequestHelper) {
	return async (request: { method: 'GET' | 'POST'; url: string; body?: unknown }) => {
		const sent = await attempt(() =>
			httpRequest({
				method: request.method,
				url: request.url,
				body: request.body as object | undefined,
				json: true,
				timeout: REQUEST_TIMEOUT_MS,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			}),
		);
		if (!sent.ok) {
			if (isTimeout(sent.error)) throw new RpcTimeoutError();
			throw sent.error;
		}
		const { statusCode, body } = sent.value as { statusCode: number; body: unknown };
		return { status: statusCode, body };
	};
}

export function rpcTransport(httpRequest: HttpRequestHelper, url: string): RpcTransport {
	const send = httpTransport(httpRequest);
	return (request) => send({ method: 'POST', url, body: request });
}
