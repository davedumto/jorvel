import type { ICredentialType, INodeProperties } from 'n8n-workflow';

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
}
