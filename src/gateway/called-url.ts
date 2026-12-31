/**
 * The URL a payer called. n8n gives a node its production webhook URL only, even while it serves
 * the test URL, so the path comes from the request and the public origin from n8n's settings.
 *
 * `requestPath` is the request's path and query, such as /webhook-test/1234/pay?x=1.
 */
export function calledUrl(productionUrl: string, requestPath: string): string {
	const production = new URL(productionUrl);
	const [path] = requestPath.split('?');
	// Without its first segment, which names the test or the production endpoint.
	const rest = path.slice(path.indexOf('/', 1));
	// A reverse proxy may serve n8n under a prefix and strip it before n8n sees the request.
	let prefix = '';
	if (path.indexOf('/', 1) > 0 && production.pathname.endsWith(rest)) {
		const endpoint = production.pathname.slice(0, -rest.length);
		prefix = endpoint.slice(0, endpoint.lastIndexOf('/'));
	}
	return `${production.origin}${prefix}${requestPath}`;
}
