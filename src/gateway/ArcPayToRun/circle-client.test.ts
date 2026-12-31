/**
 * The node checks a payer's signature itself. This pays it with Circle's own buyer scheme, so that
 * the check agrees with what a real client signs.
 */
import { BatchEvmScheme } from '@circle-fin/x402-batching/client';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { NETWORKS } from '../../core/network';
import { createGatewayClient } from '../gateway-client';
import { takePayment } from '../take-payment';
import { FakeNanopayments } from '../testing/fake-nanopayments';
import { parsePrice, paymentRequired, paymentRequirements, readPayment } from '../x402';
import type { ReadPayment } from '../x402';

const SELLER = '0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20';

describe('a payment signed by Circle’s buyer client', () => {
	it.each(['mainnet', 'testnet'] as const)('passes the node’s own checks on %s', async (name) => {
		const circle = new FakeNanopayments();
		const requirements = paymentRequirements(NETWORKS[name], parsePrice('0.01'), SELLER);
		const resource = {
			url: 'https://n8n.example/webhook/abc/pay',
			description: 'One report',
			mimeType: 'application/json' as const,
		};
		const asked = paymentRequired(requirements, resource);
		const scheme = new BatchEvmScheme(privateKeyToAccount(`0x${'47'.repeat(32)}`));
		// As GatewayClient.pay builds the header.
		const created = await scheme.createPaymentPayload(2, asked.accepts[0]);
		const header = Buffer.from(
			JSON.stringify({ ...created, resource: asked.resource, accepted: asked.accepts[0] }),
		).toString('base64');

		const outcome = await takePayment(
			{
				gateway: createGatewayClient(NETWORKS[name].gatewayApiUrl, circle.transport),
				requirements,
				resource,
				now: Date.now() / 1000,
			},
			readPayment(header) as ReadPayment,
		);

		expect(outcome.kind).toBe('paid');
		expect(circle.transfers).toHaveLength(1);
	});
});
