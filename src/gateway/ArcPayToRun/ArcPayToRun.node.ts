import { NodeConnectionTypes } from 'n8n-workflow';
import type {
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';

import { testArcAccount } from '../../../nodes/shared/testArcAccount';

export class ArcPayToRun implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Arc Pay-to-Run',
		name: 'arcPayToRun',
		icon: {
			light: 'file:../../../icons/jorvel.svg',
			dark: 'file:../../../icons/jorvel.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle: 'Not built yet',
		description: 'Charge USDC on Arc before a workflow runs',
		defaults: {
			name: 'Arc Pay-to-Run',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'arcAccountApi', required: true, testedBy: 'arcAccountTest' }],
		webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'pay' }],
		properties: [
			{
				displayName: 'This node is not built yet, so it refuses every request',
				name: 'notBuiltNotice',
				type: 'notice',
				default: '',
			},
		],
	};

	methods = { credentialTest: { arcAccountTest: testArcAccount } };

	// Payers call the webhook directly, so there is nothing to register or remove elsewhere.
	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				return true;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				return true;
			},
		},
	};

	// Stub: answers 501 itself and returns no workflow data, so nothing runs unpaid.
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		this.getResponseObject().status(501).send('Arc Pay-to-Run is not built yet');
		return { noWebhookResponse: true };
	}
}
