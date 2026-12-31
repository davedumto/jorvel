import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';

import { GET_GATEWAY_BALANCE, WITHDRAW_FROM_GATEWAY } from '../../src/gateway/send-operations';
import { testArcAccount } from '../shared/testArcAccount';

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
		credentials: [{ name: 'arcAccountApi', required: true, testedBy: 'arcAccountTest' }],
		properties: [
			{
				displayName: 'This node is not built yet, so running it fails without sending anything',
				name: 'notBuiltNotice',
				type: 'notice',
				default: '',
			},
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
		],
	};

	methods = { credentialTest: { arcAccountTest: testArcAccount } };

	// Stub: fails loudly, so no workflow can mistake it for a completed send.
	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		throw new NodeOperationError(this.getNode(), 'Arc Send is not built yet');
	}
}
