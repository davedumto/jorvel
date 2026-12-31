import { describe, expect, it } from 'vitest';

import { calledUrl } from './called-url';

describe('calledUrl', () => {
	it.each([
		['production', 'https://a.example/webhook/id/pay', '/webhook/id/pay'],
		['test', 'https://a.example/webhook/id/pay', '/webhook-test/id/pay'],
		['a port', 'http://localhost:5678/webhook/id/pay', '/webhook-test/id/pay'],
		['no webhook ID', 'https://a.example/webhook/7/arc%20pay/pay', '/webhook-test/7/arc%20pay/pay'],
		['renamed endpoints', 'https://a.example/hooks/id/pay', '/try/id/pay'],
	])('keeps the path that was called: %s', (_name, production, path) => {
		expect(calledUrl(production, path)).toBe(`${new URL(production).origin}${path}`);
	});

	it.each(['/webhook/id/pay', '/webhook-test/id/pay', '/webhook/id/pay?a=1&b=%2F'])(
		'puts back a prefix that a proxy removed: %s',
		(path) => {
			expect(calledUrl('https://a.example/team/n8n/webhook/id/pay', path)).toBe(
				`https://a.example/team/n8n${path}`,
			);
		},
	);

	it.each(['/n8n/webhook/id/pay', '/n8n/webhook-test/id/pay'])(
		'does not add a prefix that is still there: %s',
		(path) => {
			expect(calledUrl('https://a.example/n8n/webhook/id/pay', path)).toBe(
				`https://a.example${path}`,
			);
		},
	);

	it('takes a path with a single segment as it is', () => {
		expect(calledUrl('https://a.example/webhook/id/pay', '/pay')).toBe('https://a.example/pay');
	});
});
