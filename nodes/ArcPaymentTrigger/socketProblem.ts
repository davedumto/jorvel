/** Tries a WebSocket URL once, so that activation can refuse one that cannot open. */
import { attempt } from '../../src/core/rpc';
import type { Sleep } from '../../src/core/rpc';
import type { SocketLike } from './PaymentMonitor';

export const SOCKET_OPEN_TIMEOUT_MS = 10_000;

/** Returns why the socket did not open, or nothing when it did. The socket is closed either way. */
export async function socketProblem(
	createSocket: (url: string) => SocketLike,
	url: string,
	sleep: Sleep,
): Promise<string | undefined> {
	const tried = await attempt(async () => {
		const socket = createSocket(url);
		const problem = await Promise.race([
			new Promise<string | undefined>((resolve) => {
				socket.onopen = () => resolve(undefined);
				socket.onerror = () => resolve('the connection failed');
				socket.onclose = () => resolve('the connection closed');
			}),
			sleep(SOCKET_OPEN_TIMEOUT_MS).then(
				() => `no answer in ${SOCKET_OPEN_TIMEOUT_MS / 1000} seconds`,
			),
		]);
		socket.close();
		return problem;
	});
	return tried.ok ? tried.value : (tried.error as Error).message;
}
