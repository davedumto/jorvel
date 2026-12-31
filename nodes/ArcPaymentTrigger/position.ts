/**
 * The saved position, in flat top-level static data keys: n8n does not save changes inside objects
 * created while running. A scan starts at `block`, included, and skips payments at or before
 * (block, logIndex).
 */
import type { IDataObject } from 'n8n-workflow';

import type { PaymentRecord } from '../../src/core/logs';
import type { TriggerSettings } from './settings';

/** Every log of the block has been dealt with. */
export const END_OF_BLOCK = Number.MAX_SAFE_INTEGER;

/**
 * Runs at activation. The position starts at the latest block on the first activation and after
 * the network or address changes. A replay value is applied only when it differs from the one
 * already applied.
 */
export function preparePosition(
	state: IDataObject,
	settings: Pick<TriggerSettings, 'networkName' | 'watchedAddress' | 'replayFromBlock'>,
	latestBlock: bigint,
): void {
	const { networkName, watchedAddress, replayFromBlock } = settings;
	if (
		typeof state.block !== 'number' ||
		state.network !== networkName ||
		state.address !== watchedAddress
	) {
		state.network = networkName;
		state.address = watchedAddress;
		state.block = Number(latestBlock);
		state.logIndex = END_OF_BLOCK;
		delete state.paymentKey;
	}
	if ((state.replayApplied ?? '') !== replayFromBlock) {
		if (replayFromBlock !== '') {
			state.block = Number(replayFromBlock);
			state.logIndex = -1;
		}
		state.replayApplied = replayFromBlock;
	}
}

export function isNew(state: IDataObject, payment: PaymentRecord): boolean {
	const block = state.block as number;
	return (
		payment.blockNumber > block ||
		(payment.blockNumber === block && payment.logIndex > (state.logIndex as number))
	);
}

export function recordPayment(state: IDataObject, payment: PaymentRecord): void {
	state.block = payment.blockNumber;
	state.logIndex = payment.logIndex;
	state.paymentKey = payment.paymentKey;
}

/** Everything up to and including this block has been dealt with. */
export function recordScanned(state: IDataObject, toBlock: bigint): void {
	state.block = Number(toBlock);
	state.logIndex = END_OF_BLOCK;
}
