/** The operations that read and write Arc itself, through the RPC URL. */
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import type {
	ICredentialDataDecryptedObject,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	JsonObject,
} from 'n8n-workflow';

import { parseAddress } from '../../src/core/address';
import { arcConnection, chainProblem, rpcTransport } from '../../src/core/connection';
import type { ArcConnection } from '../../src/core/connection';
import { getBalances, getTransactionReport } from '../../src/core/reads';
import { attempt, createRpcClient } from '../../src/core/rpc';
import type { Attempt, RpcClient } from '../../src/core/rpc';
import {
	DEFAULT_LOOKBACK_HOURS,
	NotTriedError,
	prepareTransfer,
	startRun,
} from '../../src/core/send';
import type { SendError, Transfer, TransferResult } from '../../src/core/send';
import { accountFromKey } from '../../src/core/signer';
import { addedField, forEachItem } from '../../src/gateway/items';

/** Connects, and refuses an endpoint that is on another network. */
async function connect(
	context: IExecuteFunctions,
	credential: ICredentialDataDecryptedObject,
): Promise<{ client: RpcClient; connection: ArcConnection }> {
	const opened = await attempt(async () => arcConnection(credential));
	if (!opened.ok) {
		throw new NodeOperationError(context.getNode(), (opened.error as Error).message);
	}
	const connection = opened.value;
	const client = createRpcClient({
		transport: rpcTransport(
			async (request) => await context.helpers.httpRequest(request),
			connection.rpcUrl,
		),
		sleep,
	});
	const chain = await attempt(() => client.chainId());
	if (!chain.ok) {
		throw new NodeApiError(context.getNode(), {
			message: (chain.error as Error).message,
		} as JsonObject);
	}
	const problem = chainProblem(chain.value, connection);
	if (problem !== undefined) throw new NodeOperationError(context.getNode(), problem);
	return { client, connection };
}

async function send(
	context: IExecuteFunctions,
	credential: ICredentialDataDecryptedObject,
): Promise<INodeExecutionData[]> {
	// Every item is checked before anything is sent, so that a typing mistake in the last one
	// does not stop a run that has already paid the others.
	const prepared: Array<Attempt<Transfer>> = [];
	for (let itemIndex = 0; itemIndex < context.getInputData().length; itemIndex += 1) {
		const read = (name: string) => context.getNodeParameter(name, itemIndex, '');
		const transfer = await attempt(async () => {
			const fields = context.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject;
			return prepareTransfer({
				token: read('token'),
				recipient: read('recipient'),
				amount: read('amount'),
				memo: fields.memo,
				reference: addedField(fields, 'paymentReference'),
				maxFeeGwei: addedField(fields, 'maxFeePerGasGwei'),
			});
		});
		if (!transfer.ok && !context.continueOnFail()) {
			throw new NodeOperationError(context.getNode(), (transfer.error as Error).message, {
				itemIndex,
				description: 'Nothing was sent.',
			});
		}
		prepared.push(transfer);
	}

	const { client, connection } = await connect(context, credential);
	const started = await attempt(async () => {
		// The search happens once for the whole run, so the first item's window applies to all.
		const fields = context.getNodeParameter('additionalFields', 0, {}) as IDataObject;
		const hours = Number(fields.searchWindowHours ?? DEFAULT_LOOKBACK_HOURS);
		if (!(hours >= 1)) throw new Error('The search window must be at least 1 hour.');
		return startRun(
			{
				client,
				account: accountFromKey(credential.privateKey),
				network: connection.network,
				sleep,
				lookbackSeconds: hours * 3600,
			},
			prepared.flatMap((transfer) => (transfer.ok ? [transfer.value] : [])),
		);
	});
	if (!started.ok) {
		throw new NodeOperationError(context.getNode(), (started.error as Error).message, {
			description: 'Nothing was sent.',
		});
	}

	// What became of each item, for the error that stops a run.
	const outcomes = prepared.map(() => 'not tried');
	const told = (result: TransferResult) =>
		`${result.status}, ${result.amount} ${result.token} to ${result.recipient} (${result.transactionHash})`;
	return forEachItem(
		context,
		async (itemIndex): Promise<IDataObject> => {
			const transfer = prepared[itemIndex];
			const sent = await attempt(async () => {
				if (!transfer.ok) throw transfer.error;
				return started.value.send(transfer.value);
			});
			if (sent.ok) {
				outcomes[itemIndex] = told(sent.value);
				return { ...sent.value };
			}
			const error = sent.error as SendError;
			if (!(error instanceof NotTriedError)) {
				const { transactionHash } = error;
				outcomes[itemIndex] =
					transactionHash === undefined ? 'failed' : `failed (${transactionHash})`;
			}
			throw error;
		},
		() =>
			outcomes.length === 1
				? undefined
				: `${outcomes.map((outcome, index) => `Item ${index + 1}: ${outcome}`).join('; ')}. Running again sends again any sent item that has no payment reference.`,
	);
}

export async function runArcOperation(
	context: IExecuteFunctions,
	operation: string,
	credential: ICredentialDataDecryptedObject,
): Promise<INodeExecutionData[]> {
	if (operation === 'send') return send(context, credential);

	const { client, connection } = await connect(context, credential);
	const { network } = connection;
	if (operation === 'getBalance') {
		return forEachItem(context, async (itemIndex): Promise<IDataObject> => {
			const fields = context.getNodeParameter('balanceFields', itemIndex, {}) as IDataObject;
			const typed = String(fields.address ?? '');
			const address = parseAddress(typed.trim() || credential.receivingAddress, 'address');
			return { ...(await getBalances(client, network, address)) };
		});
	}
	if (operation === 'getTransaction') {
		return forEachItem(context, async (itemIndex): Promise<IDataObject> => {
			const hash = context.getNodeParameter('transactionHash', itemIndex);
			return { ...(await getTransactionReport(client, network, hash)) };
		});
	}
	throw new NodeOperationError(context.getNode(), `Unknown operation: "${operation}".`);
}
