/** Turns the Arc account credential into the endpoints to use, and n8n's request helper into a transport. */
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

import { NETWORKS } from '../../src/core/network';
import type { Network, NetworkName } from '../../src/core/network';
import { attempt, RpcTimeoutError } from '../../src/core/rpc';
import type { RpcTransport } from '../../src/core/rpc';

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
export function arcConnection(credential: IDataObject): ArcConnection {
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

export const REQUEST_TIMEOUT_MS = 15_000;

function isTimeout(error: unknown): boolean {
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
	return (
		code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout|timed out/i.test(String(message))
	);
}

export function rpcTransport(
	httpRequest: (options: IHttpRequestOptions) => Promise<unknown>,
	url: string,
): RpcTransport {
	return async (request) => {
		const sent = await attempt(() =>
			httpRequest({
				method: 'POST',
				url,
				body: request as unknown as IDataObject,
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
