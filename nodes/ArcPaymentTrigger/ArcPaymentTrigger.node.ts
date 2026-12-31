import { NodeConnectionTypes } from 'n8n-workflow';
import type {
	INodeType,
	INodeTypeDescription,
	ITriggerFunctions,
	ITriggerResponse,
} from 'n8n-workflow';

import { testArcAccount } from '../shared/testArcAccount';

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
		subtitle: 'Not built yet',
		description: 'Starts a workflow when USDC or EURC arrives on Arc',
		defaults: {
			name: 'Arc Payment Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'arcAccountApi', required: true, testedBy: 'arcAccountTest' }],
		properties: [
			{
				displayName: 'This node is not built yet, so it never starts the workflow',
				name: 'notBuiltNotice',
				type: 'notice',
				default: '',
			},
		],
	};

	methods = { credentialTest: { arcAccountTest: testArcAccount } };

	// Stub: opens no connection and emits nothing.
	async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
		return {};
	}
}
