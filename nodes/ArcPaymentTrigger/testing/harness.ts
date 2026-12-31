/** A fake clock, a fake WebSocket and a stand-in for n8n around the fake chain. */
import type { IDataObject } from 'n8n-workflow';

import type { PaymentRecord } from '../../../src/core/logs';
import { NETWORKS, SYSTEM_EMITTER } from '../../../src/core/network';
import { createRpcClient } from '../../../src/core/rpc';
import type { RawLog } from '../../../src/core/rpc';
import { transferLog, txHash } from '../../../src/core/testing/fabricate';
import { FakeChain } from '../../../src/core/testing/fake-chain';
import { PaymentMonitor } from '../PaymentMonitor';
import type { SocketLike } from '../PaymentMonitor';
import { preparePosition } from '../position';
import { readSettings } from '../settings';
import type { TriggerParameters } from '../settings';

export const WATCHED = '0x2222222222222222222222222222222222222222';
export const SENDER = '0x1111111111111111111111111111111111111111';
export const ONE = BigInt('1000000000000000000');
export const network = NETWORKS.testnet;

/** A USDC payment to the watched address, one per block by default. */
export function payment(
	block: number,
	options: Partial<Parameters<typeof transferLog>[0]> = {},
): RawLog {
	return transferLog({
		emitter: SYSTEM_EMITTER,
		from: SENDER,
		to: WATCHED,
		units: ONE,
		block,
		logIndex: 0,
		tx: txHash(block * 1000 + (options.logIndex ?? 0)),
		...options,
	});
}

async function settle(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Time passes only when a test advances it. */
export class FakeClock {
	time = 0;
	private timers: Array<{ at: number; wake: () => void }> = [];

	readonly now = () => this.time;

	readonly sleep = async (milliseconds: number): Promise<void> => {
		await new Promise<void>((wake) => this.timers.push({ at: this.time + milliseconds, wake }));
	};

	async advance(milliseconds: number): Promise<void> {
		const end = this.time + milliseconds;
		await settle();
		for (;;) {
			this.timers.sort((a, b) => a.at - b.at);
			const next = this.timers[0];
			if (next === undefined || next.at > end) break;
			this.timers.shift();
			this.time = next.at;
			next.wake();
			await settle();
		}
		this.time = end;
	}
}

export class FakeSocket implements SocketLike {
	onopen: SocketLike['onopen'] = null;
	onmessage: SocketLike['onmessage'] = null;
	onclose: SocketLike['onclose'] = null;
	onerror: SocketLike['onerror'] = null;
	readonly sent: Array<{ method: string; params: unknown[] }> = [];
	closed = false;

	constructor(readonly url: string) {}

	send(data: string): void {
		this.sent.push(JSON.parse(data) as { method: string; params: unknown[] });
	}

	close(): void {
		this.closed = true;
	}

	open(): void {
		this.onopen?.();
	}

	receive(message: unknown): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}

	head(number: number): void {
		this.receive({
			method: 'eth_subscription',
			params: { result: { number: `0x${number.toString(16)}` } },
		});
	}

	log(log: RawLog): void {
		this.receive({ method: 'eth_subscription', params: { result: log } });
	}

	drop(): void {
		this.onclose?.();
	}
}

export const DEFAULT_PARAMETERS: TriggerParameters = {
	watchedAddress: WATCHED,
	token: 'both',
	minimumAmount: '0',
	memoFilter: '',
	ignoreMintedUsdc: true,
	replayFromBlock: '',
	compatibilityMode: false,
	chunkSize: 9999,
};

export function settingsFor(parameters: Partial<TriggerParameters> = {}) {
	return readSettings(
		{ ...DEFAULT_PARAMETERS, ...parameters },
		{ networkName: 'testnet', network, rpcUrl: network.rpcUrl, wsUrl: network.wsUrl },
	);
}

/**
 * Does what n8n does with a trigger's static data: keeps a copy when activation completes and on
 * each emit, and gives a restarted trigger that copy, not the object in memory.
 */
export class FakeHost {
	readonly clock = new FakeClock();
	readonly delivered: PaymentRecord[] = [];
	readonly warnings: string[] = [];
	readonly sockets: FakeSocket[] = [];
	saved: IDataObject = {};
	state: IDataObject = {};
	monitor?: PaymentMonitor;
	/** Set to false to imitate n8n failing to create the run. */
	createsRuns = true;
	onEmit?: (record: PaymentRecord) => void;

	constructor(readonly chain = new FakeChain({ head: BigInt(100) })) {}

	async activate(
		parameters: Partial<TriggerParameters> = {},
		options: { webSocket?: boolean } = {},
	): Promise<PaymentMonitor> {
		const settings = settingsFor(parameters);
		const client = createRpcClient({ transport: this.chain.transport, sleep: this.clock.sleep });
		this.state = { ...this.saved };
		const state = this.state;
		preparePosition(state, settings, this.chain.head);
		this.saved = { ...state };

		this.monitor = new PaymentMonitor({
			client,
			settings,
			state,
			emit: (record) => {
				this.saved = { ...state };
				if (this.createsRuns) this.delivered.push(record);
				this.onEmit?.(record);
			},
			sleep: this.clock.sleep,
			now: this.clock.now,
			createSocket:
				options.webSocket === false
					? undefined
					: (url) => {
							const socket = new FakeSocket(url);
							this.sockets.push(socket);
							return socket;
						},
			warn: (message) => this.warnings.push(message),
		});
		this.monitor.start();
		return this.monitor;
	}

	/** Deactivation, or the process going away: only the saved copy survives. */
	deactivate(): void {
		this.monitor?.stop();
	}

	get socket(): FakeSocket {
		return this.sockets[this.sockets.length - 1];
	}

	get blocks(): number[] {
		return this.delivered.map((record) => record.blockNumber);
	}

	/** New blocks arrive on the chain: those of these logs, and one after them, as on a live one. */
	mine(...logs: RawLog[]): void {
		this.chain.logs.push(...logs);
		for (const log of logs) {
			const block = BigInt(log.blockNumber) + BigInt(1);
			if (block > this.chain.head) this.chain.head = block;
		}
	}
}
