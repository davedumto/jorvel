/** Validates what the owner typed. Every message is meant to be read by them. */
import type { Amount } from '../../src/core/money';
import { parseAmount } from '../../src/core/money';
import type { TokenSymbol } from '../../src/core/logs';
import { DEFAULT_CHUNK_SIZE } from '../../src/core/rpc';
import type { ArcConnection } from '../../src/core/connection';

export interface TriggerParameters {
	readonly watchedAddress: unknown;
	readonly token: unknown;
	readonly minimumAmount: unknown;
	readonly memoFilter: unknown;
	readonly ignoreMintedUsdc: unknown;
	readonly replayFromBlock: unknown;
	readonly compatibilityMode: unknown;
	readonly chunkSize: unknown;
}

export interface TriggerSettings extends ArcConnection {
	/** Lowercase. */
	readonly watchedAddress: string;
	readonly tokens: readonly TokenSymbol[];
	readonly minimum: Amount;
	/** Empty for no filter. */
	readonly memoFilter: string;
	readonly ignoreMintedUsdc: boolean;
	/** The block number as written, or empty. */
	readonly replayFromBlock: string;
	readonly compatibilityMode: boolean;
	readonly chunkSize: number;
}

const TOKENS: Readonly<Record<string, readonly TokenSymbol[]>> = {
	USDC: ['USDC'],
	EURC: ['EURC'],
	both: ['USDC', 'EURC'],
};

function text(value: unknown): string {
	return value === undefined || value === null ? '' : String(value).trim();
}

export function readSettings(
	parameters: TriggerParameters,
	connection: ArcConnection,
): TriggerSettings {
	const watchedAddress = text(parameters.watchedAddress);
	if (!/^0x[0-9a-fA-F]{40}$/.test(watchedAddress)) {
		throw new Error('Watched Address must be 0x followed by 40 hexadecimal characters.');
	}
	if (/^0x0{40}$/.test(watchedAddress)) {
		throw new Error('Watched Address cannot be the zero address.');
	}
	const tokens = TOKENS[text(parameters.token)];
	if (tokens === undefined) throw new Error('Token must be USDC, EURC or both.');

	const replay = parameters.replayFromBlock ?? '';
	// An expression can give a list or a boolean, which would read as a number once it is text.
	const replayFromBlock =
		typeof replay === 'string' || typeof replay === 'number' ? text(replay) : '?';
	if (replayFromBlock !== '' && !/^\d{1,15}$/.test(replayFromBlock)) {
		throw new Error('Replay From Block must be a whole block number, or empty.');
	}
	const chunkSize = Number(parameters.chunkSize ?? DEFAULT_CHUNK_SIZE);
	if (!Number.isInteger(chunkSize) || chunkSize < 1) {
		throw new Error('Chunk Size must be a whole number of at least 1.');
	}

	return {
		...connection,
		watchedAddress: watchedAddress.toLowerCase(),
		tokens,
		// 18 decimals, so that a minimum can be as fine as native USDC.
		minimum: parseAmount(text(parameters.minimumAmount) || '0', 18),
		memoFilter: text(parameters.memoFilter),
		ignoreMintedUsdc: parameters.ignoreMintedUsdc !== false,
		replayFromBlock: replayFromBlock === '' ? '' : String(Number(replayFromBlock)),
		compatibilityMode: parameters.compatibilityMode === true,
		chunkSize,
	};
}
