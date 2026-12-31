import { NodeConnectionTypes } from 'n8n-workflow';
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';

import {
	GET_GATEWAY_BALANCE,
	gatewayProperties,
	runGatewayOperation,
	WITHDRAW_FROM_GATEWAY,
} from '../../src/gateway/send-operations';
import { runArcOperation } from './operations';

export class ArcSend implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Arc Send',
		name: 'arcSend',
		icon: {
			light: 'file:../../icons/jorvel.svg',
			dark: 'file:../../icons/jorvel.dark.svg',
		},
		group: ['output'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Send USDC or EURC on Arc',
		defaults: {
			name: 'Arc Send',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		// Not an AI tool in the first release. n8n's lint wants the property present,
		// and its type has no `false`.
		usableAsTool: undefined,
		credentials: [{ name: 'arcAccountApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Get Balance', value: 'getBalance', action: 'Get balance' },
					// The Gateway entries stay literal: n8n's lint rules cannot read imported ones.
					{
						name: 'Get Gateway Balance',
						value: GET_GATEWAY_BALANCE,
						action: 'Get gateway balance',
					},
					{ name: 'Get Transaction', value: 'getTransaction', action: 'Get a transaction' },
					{ name: 'Send', value: 'send', action: 'Send USDC or EURC' },
					{
						name: 'Withdraw From Gateway',
						value: WITHDRAW_FROM_GATEWAY,
						action: 'Withdraw from gateway',
					},
				],
				default: 'send',
			},
			{
				displayName: 'Recipient',
				name: 'recipient',
				type: 'string',
				required: true,
				default: '',
				placeholder: '0x0000000000000000000000000000000000000000',
				description: 'The Arc address to pay',
				displayOptions: { show: { operation: ['send'] } },
			},
			{
				displayName: 'Token',
				name: 'token',
				type: 'options',
				options: [
					{ name: 'EURC', value: 'EURC' },
					{ name: 'USDC', value: 'USDC' },
				],
				required: true,
				default: 'USDC',
				displayOptions: { show: { operation: ['send'] } },
			},
			{
				displayName: 'Amount',
				name: 'amount',
				type: 'string',
				required: true,
				default: '',
				placeholder: '5.00',
				description: 'As a decimal string with at most 6 decimal places, such as 5 or 0.25',
				displayOptions: { show: { operation: ['send'] } },
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add field',
				default: {},
				displayOptions: { show: { operation: ['send'] } },
				options: [
					{
						displayName: 'Maximum Fee Per Gas (Gwei)',
						name: 'maxFeePerGasGwei',
						type: 'number',
						typeOptions: { minValue: 20 },
						default: 200,
						description:
							'The most to offer for gas, in billionths of a USDC. Nothing is sent when the network asks more. A transfer uses about 100,000 gas.',
					},
					{
						displayName: 'Memo',
						name: 'memo',
						type: 'string',
						default: '',
						description:
							'Text written on-chain with the payment, up to 1,024 bytes. Anyone can read it.',
					},
					{
						displayName: 'Payment Reference',
						name: 'paymentReference',
						type: 'string',
						default: '',
						placeholder: 'order-1234',
						description:
							'Set this on every payment that must not happen twice, such as an order ID or the payment being refunded. A payment with the same reference in the search window is not sent again.',
					},
					{
						displayName: 'Search Window (Hours)',
						name: 'searchWindowHours',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 24,
						description: 'How far back to look for an earlier payment with the same reference',
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'balanceFields',
				type: 'collection',
				placeholder: 'Add field',
				default: {},
				displayOptions: { show: { operation: ['getBalance'] } },
				options: [
					{
						displayName: 'Address',
						name: 'address',
						type: 'string',
						default: '',
						placeholder: '0x0000000000000000000000000000000000000000',
						description: "Whose balance to read. Empty means the credential's receiving address.",
					},
				],
			},
			{
				displayName: 'Transaction Hash',
				name: 'transactionHash',
				type: 'string',
				required: true,
				default: '',
				placeholder: '0x…',
				displayOptions: { show: { operation: ['getTransaction'] } },
			},
			...gatewayProperties,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const operation = this.getNodeParameter('operation', 0) as string;
		const credential = await this.getCredentials('arcAccountApi');
		const isGateway = operation === GET_GATEWAY_BALANCE || operation === WITHDRAW_FROM_GATEWAY;
		return [
			isGateway
				? await runGatewayOperation(this, operation, credential)
				: await runArcOperation(this, operation, credential),
		];
	}
}
