import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';
import type {
	IDataObject,
	INodeType,
	INodeTypeDescription,
	ITriggerFunctions,
	ITriggerResponse,
	JsonObject,
} from 'n8n-workflow';

import { arcConnection, chainProblem, rpcTransport } from '../../src/core/connection';
import type { ArcConnection } from '../../src/core/connection';
import type { PaymentRecord } from '../../src/core/logs';
import { attempt, createRpcClient, DEFAULT_CHUNK_SIZE } from '../../src/core/rpc';
import { PaymentMonitor } from './PaymentMonitor';
import type { SocketLike } from './PaymentMonitor';
import { preparePosition } from './position';
import { readSettings } from './settings';
import type { TriggerSettings } from './settings';
import { socketProblem } from './socketProblem';
import { findTestPayment } from './testEvent';

/**
 * The activations a person asked for. The others, such as after a restart, must not stop a
 * workflow that was running.
 */
const USER_ACTIVATIONS: readonly string[] = ['activate', 'create', 'update'];

/** The workflow item: the payment record, with the memo as text when it is valid UTF-8. */
function toItem(payment: PaymentRecord): IDataObject {
	const item: IDataObject = { ...payment };
	if (payment.memo !== undefined) {
		const bytes = Buffer.from(payment.memo.slice(2), 'hex');
		const memoText = bytes.toString('utf8');
		if (Buffer.from(memoText, 'utf8').equals(bytes)) item.memoText = memoText;
	}
	return item;
}

export class ArcPaymentTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Arc Payment Trigger',
		name: 'arcPaymentTrigger',
		icon: {
			light: 'file:../../icons/jorvel.svg',
			dark: 'file:../../icons/jorvel.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["token"] === "both" ? "USDC and EURC" : $parameter["token"]}}',
		description:
			'Starts a workflow when USDC or EURC arrives on Arc. Use one Arc Payment Trigger per workflow.',
		defaults: {
			name: 'Arc Payment Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'arcAccountApi', required: true }],
		properties: [
			{
				displayName:
					'Use only one Arc Payment Trigger in a workflow. Two can erase each other’s saved position.',
				name: 'oneTriggerNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Watched Address',
				name: 'watchedAddress',
				type: 'string',
				required: true,
				default: '',
				placeholder: '0x0000000000000000000000000000000000000000',
				description: 'Payments to this Arc address start the workflow',
			},
			{
				displayName: 'Token',
				name: 'token',
				required: true,
				type: 'options',
				options: [
					{ name: 'EURC', value: 'EURC' },
					{ name: 'USDC', value: 'USDC' },
					{ name: 'USDC and EURC', value: 'both' },
				],
				default: 'USDC',
			},
			{
				displayName: 'Minimum Amount',
				name: 'minimumAmount',
				required: true,
				type: 'string',
				default: '0',
				placeholder: '0.50',
				description: 'Smaller payments start nothing. Write it as a decimal number.',
			},
			{
				displayName: 'Ignore Minted USDC',
				name: 'ignoreMintedUsdc',
				required: true,
				type: 'boolean',
				default: true,
				description:
					'Whether to skip USDC minted to the address, such as a Gateway withdrawal or a bridge arrival',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Chunk Size',
						name: 'chunkSize',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 9999,
						description:
							'Blocks read per request. Arc allows up to 10,000. Lower it for a provider that allows fewer.',
					},
					{
						displayName: 'Compatibility Mode',
						name: 'compatibilityMode',
						type: 'boolean',
						default: false,
						description:
							'Whether to check once a minute over HTTP instead of keeping a connection open',
					},
					{
						displayName: 'Memo Filter',
						name: 'memoFilter',
						type: 'string',
						default: '',
						description:
							'Only start for payments with this memo: the exact memo text, or a 32-byte memo ID as hex. Leave empty for all payments.',
					},
					{
						displayName: 'Replay From Block',
						name: 'replayFromBlock',
						type: 'string',
						default: '',
						description:
							'A block number to read again from, applied once when the workflow is activated. Clear it afterwards. Replayed payments carry the same paymentKey.',
					},
				],
			},
		],
	};

	async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
		const credential = await this.getCredentials('arcAccountApi');
		const options = this.getNodeParameter('options', {}) as IDataObject;

		let connection: ArcConnection;
		let settings: TriggerSettings;
		try {
			connection = arcConnection(credential);
			settings = readSettings(
				{
					watchedAddress: this.getNodeParameter('watchedAddress'),
					token: this.getNodeParameter('token'),
					minimumAmount: this.getNodeParameter('minimumAmount'),
					memoFilter: options.memoFilter,
					ignoreMintedUsdc: this.getNodeParameter('ignoreMintedUsdc'),
					replayFromBlock: options.replayFromBlock,
					compatibilityMode: options.compatibilityMode,
					chunkSize: options.chunkSize ?? DEFAULT_CHUNK_SIZE,
				},
				connection,
			);
		} catch (error) {
			throw new NodeOperationError(this.getNode(), (error as Error).message);
		}

		const client = createRpcClient({
			transport: rpcTransport(
				async (request) => await this.helpers.httpRequest(request),
				settings.rpcUrl,
			),
			sleep,
		});
		const failure = (error: unknown) =>
			new NodeApiError(this.getNode(), { message: (error as Error).message } as JsonObject);
		const emit = (payment: PaymentRecord) =>
			this.emit([this.helpers.returnJsonArray([toItem(payment)])]);

		const chain = await attempt(() => client.chainId());
		if (!chain.ok) throw failure(chain.error);
		const wrongChain = chainProblem(chain.value, connection);
		if (wrongChain !== undefined) throw new NodeOperationError(this.getNode(), wrongChain);

		if (this.getMode() === 'manual') {
			let stopped = false;
			return {
				closeFunction: async () => {
					stopped = true;
				},
				manualTriggerFunction: async () => {
					const found = await attempt(() =>
						findTestPayment(client, settings, sleep, () => stopped),
					);
					if (!found.ok) throw failure(found.error);
					if (found.value !== undefined) emit(found.value);
				},
			};
		}

		let createSocket =
			typeof WebSocket === 'undefined'
				? undefined
				: (url: string) => new WebSocket(url) as unknown as SocketLike;
		if (createSocket === undefined && !settings.compatibilityMode) {
			this.logger.warn(
				'Arc Payment Trigger uses compatibility mode: this Node.js has no built-in WebSocket client.',
			);
		}
		if (createSocket !== undefined && !settings.compatibilityMode) {
			const problem = await socketProblem(createSocket, settings.wsUrl, sleep);
			if (problem !== undefined) {
				if (USER_ACTIVATIONS.includes(this.getActivationMode())) {
					throw new NodeOperationError(
						this.getNode(),
						`Could not open the WebSocket URL: ${problem}. Check the URL, or turn on Compatibility Mode in the node's options to check once a minute over HTTP instead.`,
					);
				}
				this.logger.warn(
					`Arc Payment Trigger could not open the WebSocket URL: ${problem}. It uses compatibility mode until the workflow is activated again.`,
				);
				createSocket = undefined;
			}
		}

		const state = this.getWorkflowStaticData('node');
		const latest = await attempt(() => client.blockNumber());
		if (!latest.ok) throw failure(latest.error);
		const { replayFromBlock } = settings;
		// A position past the end of the chain would start nothing, for as long as it stayed there.
		if (replayFromBlock !== '' && BigInt(replayFromBlock) > latest.value) {
			throw new NodeOperationError(
				this.getNode(),
				`Replay From Block is ${replayFromBlock}, but the latest block is ${latest.value}. Enter a block that exists, or clear the field.`,
			);
		}
		// n8n saves this when activation completes.
		preparePosition(state, settings, latest.value);

		const monitor = new PaymentMonitor({
			client,
			settings,
			state,
			emit,
			sleep,
			now: () => Date.now(),
			createSocket,
			warn: (message) => this.logger.warn(message),
		});
		monitor.start();

		return { closeFunction: async () => monitor.stop() };
	}
}
