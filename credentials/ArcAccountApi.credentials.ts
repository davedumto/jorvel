import type { ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

import { NETWORKS } from '../src/core/network';

const { mainnet, testnet } = NETWORKS;

/** The RPC URL that was set, or the public one for the chosen network. */
const RPC_URL = `={{ ($credentials.rpcUrl || '').trim() || ($credentials.network === 'mainnet' ? '${mainnet.rpcUrl}' : '${testnet.rpcUrl}') }}`;

export class ArcAccountApi implements ICredentialType {
	name = 'arcAccountApi';

	displayName = 'Arc Account API';

	icon = {
		light: 'file:../icons/jorvel.svg',
		dark: 'file:../icons/jorvel.dark.svg',
	} as const;

	documentationUrl = 'https://docs.arc.io/arc/references/connect-to-arc';

	properties: INodeProperties[] = [
		{
			displayName: 'Network',
			name: 'network',
			type: 'options',
			options: [
				{ name: 'Mainnet', value: 'mainnet' },
				{ name: 'Testnet', value: 'testnet' },
			],
			default: 'testnet',
		},
		{
			displayName: 'RPC URL',
			name: 'rpcUrl',
			type: 'string',
			default: '',
			placeholder: 'https://rpc.testnet.arc.io',
			description: 'Leave empty to use the public Arc endpoint for the chosen network',
		},
		{
			displayName: 'WebSocket URL',
			name: 'wsUrl',
			type: 'string',
			default: '',
			placeholder: 'wss://rpc.testnet.arc.io',
			description:
				'Leave empty to use the public Arc endpoint, or the RPC URL over WebSocket if you set one',
		},
		{
			displayName: 'Receiving Address',
			name: 'receivingAddress',
			type: 'string',
			default: '',
			required: true,
			placeholder: '0x0000000000000000000000000000000000000000',
			description: 'The Arc address that payments arrive at',
		},
		{
			displayName: 'Private Key',
			name: 'privateKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Needed only to send or withdraw',
		},
	];

	/**
	 * Asks the RPC URL for its chain ID. It is a request for n8n to make, so it goes the way n8n's
	 * other requests go, through a proxy if one is set. n8n's rules can only fail a test on a value
	 * equal to a fixed one, so this shows that the endpoint answers, not that it is on the chosen
	 * network. Activating a workflow checks the network. n8n allows this request five minutes and
	 * ignores a time limit set here.
	 */
	test: ICredentialTestRequest = {
		request: {
			method: 'POST',
			baseURL: RPC_URL,
			url: '',
			body: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
			json: true,
		},
		rules: [
			{
				// No "result" means a JSON-RPC error, or an answer that is not JSON-RPC.
				type: 'responseSuccessBody',
				properties: {
					key: 'result',
					value: undefined,
					message: 'The RPC URL did not answer eth_chainId with a chain ID',
				},
			},
		],
	};
}
