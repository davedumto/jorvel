/** Arc Send's two Gateway operations: "get Gateway balance" and "withdraw from Gateway". */
import { NodeOperationError, sleep } from 'n8n-workflow';
import type {
	ICredentialDataDecryptedObject,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';

import { parseAddress } from '../core/address';
import { arcConnection, httpTransport, rpcTransport } from '../core/connection';
import type { HttpRequestOptions } from '../core/connection';
import { formatAmount } from '../core/money';
import { attempt, createRpcClient } from '../core/rpc';
import { accountFromKey } from '../core/signer';
import { createGatewayClient } from './gateway-client';
import { addedField, forEachItem } from './items';
import { DEFAULT_MAX_FEE, prepareWithdrawal, withdraw } from './withdraw';

export const GET_GATEWAY_BALANCE = 'getGatewayBalance';
export const WITHDRAW_FROM_GATEWAY = 'withdrawFromGateway';

export const gatewayProperties: INodeProperties[] = [
	{
		displayName: 'Additional Fields',
		name: 'gatewayBalanceFields',
		type: 'collection',
		placeholder: 'Add field',
		default: {},
		displayOptions: { show: { operation: [GET_GATEWAY_BALANCE] } },
		options: [
			{
				displayName: 'Address',
				name: 'address',
				type: 'string',
				default: '',
				placeholder: '0x0000000000000000000000000000000000000000',
				description:
					"Whose Gateway balance to read. Empty means the credential's receiving address.",
			},
		],
	},
	{
		displayName: 'Amount',
		name: 'withdrawAmount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '5.00',
		description:
			'USDC to withdraw to the receiving address, as a decimal string. The fee is taken from the Gateway balance on top of it.',
		displayOptions: { show: { operation: [WITHDRAW_FROM_GATEWAY] } },
	},
	{
		displayName: 'Additional Fields',
		name: 'withdrawFields',
		type: 'collection',
		placeholder: 'Add field',
		default: {},
		displayOptions: { show: { operation: [WITHDRAW_FROM_GATEWAY] } },
		options: [
			{
				displayName: 'Maximum Fee',
				name: 'maxFee',
				type: 'string',
				default: DEFAULT_MAX_FEE,
				description:
					'The most USDC Circle may take for the withdrawal. Nothing is withdrawn when its quote is above this.',
			},
			{
				displayName: 'Reference',
				name: 'reference',
				type: 'string',
				default: '',
				placeholder: 'payout-2027-01',
				description:
					'Set this on a withdrawal that must not happen twice. The same amount with the same reference is not withdrawn again.',
			},
		],
	},
];

export async function runGatewayOperation(
	context: IExecuteFunctions,
	operation: string,
	credential: ICredentialDataDecryptedObject,
): Promise<INodeExecutionData[]> {
	const { network, rpcUrl } = arcConnection(credential);
	const httpRequest = async (request: HttpRequestOptions) =>
		await context.helpers.httpRequest(request);
	const gateway = createGatewayClient(network.gatewayApiUrl, httpTransport(httpRequest));
	const fail = (error: unknown) =>
		new NodeOperationError(context.getNode(), (error as Error).message);

	if (operation === GET_GATEWAY_BALANCE) {
		return forEachItem(context, async (itemIndex): Promise<IDataObject> => {
			const fields = context.getNodeParameter('gatewayBalanceFields', itemIndex, {}) as IDataObject;
			const typed = String(fields.address ?? '');
			const address = parseAddress(typed.trim() || credential.receivingAddress, 'address');
			const balance = await gateway.balance(address, network.cctpDomain);
			return { address, usdc: formatAmount(balance) };
		});
	}

	const ready = await attempt(async () => ({
		account: accountFromKey(credential.privateKey),
		receivingAddress: parseAddress(credential.receivingAddress, 'receiving address'),
	}));
	if (!ready.ok) throw fail(ready.error);
	const client = createRpcClient({ transport: rpcTransport(httpRequest, rpcUrl), sleep });
	const done: string[] = [];
	return forEachItem(
		context,
		async (itemIndex): Promise<IDataObject> => {
			const fields = context.getNodeParameter('withdrawFields', itemIndex, {}) as IDataObject;
			const withdrawal = prepareWithdrawal({
				amount: context.getNodeParameter('withdrawAmount', itemIndex),
				maxFee: fields.maxFee,
				reference: addedField(fields, 'reference'),
			});
			const result = await withdraw(
				{ ...ready.value, gateway, client, network, sleep },
				withdrawal,
			);
			const trace = result.transferId ?? result.transactionHash ?? 'none';
			done.push(`${result.amount} USDC (${result.status}, ${trace})`);
			return { ...result };
		},
		() => (done.length === 0 ? undefined : `Already withdrawn in this run: ${done.join(', ')}.`),
	);
}
