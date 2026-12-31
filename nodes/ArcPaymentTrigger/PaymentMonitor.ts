/**
 * Watches for payments while the workflow is active. The socket and the timer only ask for a scan;
 * the scan is the only thing that starts runs or moves the position, and only one runs at a time.
 */
import { jsonParse } from 'n8n-workflow';
import type { IDataObject } from 'n8n-workflow';

import type { PaymentRecord } from '../../src/core/logs';
import { attempt } from '../../src/core/rpc';
import type { RpcClient, Sleep } from '../../src/core/rpc';
import {
	lastReadable,
	PAUSE_BETWEEN_REQUESTS_MS,
	readPaymentChunks,
	transferFilter,
} from './payments';
import { isNew, recordPayment, recordScanned } from './position';
import type { TriggerSettings } from './settings';

/** The part of the WebSocket interface that is used. */
export interface SocketLike {
	onopen: ((event?: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event?: unknown) => void) | null;
	onerror: ((event?: unknown) => void) | null;
	send(data: string): void;
	close(): void;
}

export interface MonitorDependencies {
	readonly client: RpcClient;
	readonly settings: TriggerSettings;
	/** The node's static data, already prepared. */
	readonly state: IDataObject;
	/** Hands one payment to n8n, which saves the static data as it does so. */
	readonly emit: (payment: PaymentRecord) => void;
	readonly sleep: Sleep;
	readonly now: () => number;
	/** Absent when Node has no built-in WebSocket client. */
	readonly createSocket?: (url: string) => SocketLike;
	readonly warn: (message: string) => void;
}

export const TICK_MS = 1000;
export const SCAN_INTERVAL_MS = 60_000;
export const SILENCE_LIMIT_MS = 10_000;
export const RECONNECT_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
export const PAUSE_BETWEEN_RUNS_MS = 200;
/** Retries when the HTTP endpoint has not yet reached the block the socket announced. */
export const BEHIND_DELAY_MS = 500;
export const BEHIND_RETRIES = 10;

interface SubscriptionMessage {
	id?: unknown;
	error?: unknown;
	method?: unknown;
	params?: { result?: { topics?: unknown; blockNumber?: unknown; number?: unknown } };
}

export class PaymentMonitor {
	private stopped = false;
	private scanning = false;
	private scanWanted = false;
	private wantedBlock = BigInt(0);
	private lastScanAt = Number.NEGATIVE_INFINITY;
	private socket: SocketLike | undefined;
	private lastBlockAt = 0;
	private reconnects = 0;

	constructor(private readonly deps: MonitorDependencies) {}

	get live(): boolean {
		return !this.deps.settings.compatibilityMode && this.deps.createSocket !== undefined;
	}

	start(): void {
		if (this.live) this.connect();
		void this.tick();
	}

	stop(): void {
		this.stopped = true;
		this.closeSocket();
	}

	private async tick(): Promise<void> {
		while (!this.stopped) {
			await this.deps.sleep(TICK_MS);
			if (this.stopped) return;
			const now = this.deps.now();
			// The first tick scans, so that catch-up starts after activation has returned.
			if (now - this.lastScanAt >= SCAN_INTERVAL_MS) this.requestScan();
			if (this.socket !== undefined && now - this.lastBlockAt >= SILENCE_LIMIT_MS) {
				this.reconnect(this.socket, 'no new block arrived');
			}
		}
	}

	requestScan(block = BigInt(0)): void {
		if (block > this.wantedBlock) this.wantedBlock = block;
		this.scanWanted = true;
		if (!this.scanning) void this.runScans();
	}

	private async runScans(): Promise<void> {
		this.scanning = true;
		// Retries since a scan last got further. With payments arriving in every block the scans do
		// not stop, so a count for all of them would run out.
		let behind = 0;
		let reached = BigInt(0);
		while (this.scanWanted && !this.stopped) {
			this.scanWanted = false;
			this.lastScanAt = this.deps.now();
			const scan = await attempt(() => this.scan());
			if (!scan.ok) {
				// Nothing unread was passed, so the next scan retries from the same place.
				this.deps.warn(`Arc Payment Trigger could not scan: ${(scan.error as Error).message}`);
				break;
			}
			if (scan.value > reached) behind = 0;
			reached = scan.value;
			if (scan.value < this.wantedBlock && behind < BEHIND_RETRIES) {
				behind += 1;
				await this.deps.sleep(BEHIND_DELAY_MS);
				this.scanWanted = true;
			}
		}
		this.scanning = false;
	}

	/** Reads from the saved position to the block before the latest, and returns that block. */
	private async scan(): Promise<bigint> {
		const { client, settings, state, sleep, emit } = this.deps;
		const latest = lastReadable(await client.blockNumber());
		const chunks = readPaymentChunks(
			client,
			settings,
			sleep,
			BigInt(state.block as number),
			latest,
		);
		for await (const { toBlock, payments } of chunks) {
			for (const payment of payments) {
				if (this.stopped) return latest;
				if (!isNew(state, payment)) continue;
				recordPayment(state, payment);
				emit(payment);
				await sleep(PAUSE_BETWEEN_RUNS_MS);
			}
			if (this.stopped) return latest;
			recordScanned(state, toBlock);
			if (toBlock < latest) await sleep(PAUSE_BETWEEN_REQUESTS_MS);
		}
		return latest;
	}

	private connect(): void {
		if (this.stopped || this.deps.createSocket === undefined) return;
		const socket = this.deps.createSocket(this.deps.settings.wsUrl);
		this.socket = socket;
		this.lastBlockAt = this.deps.now();

		socket.onopen = () => {
			const subscriptions = [['logs', transferFilter(this.deps.settings)], ['newHeads']];
			subscriptions.forEach((params, index) => {
				socket.send(
					JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'eth_subscribe', params }),
				);
			});
			// Catches what arrived while there was no connection.
			this.requestScan();
		};
		socket.onmessage = (event) => this.receive(socket, String(event.data));
		socket.onclose = () => this.reconnect(socket, 'the connection closed');
		socket.onerror = () => this.reconnect(socket, 'the connection failed');
	}

	private receive(socket: SocketLike, data: string): void {
		if (socket !== this.socket) return;
		const message = jsonParse<SubscriptionMessage | null>(data, { fallbackValue: null });
		if (message?.error !== undefined) {
			this.reconnect(socket, 'the subscription was refused');
			return;
		}
		const result = message?.method === 'eth_subscription' ? message.params?.result : undefined;
		if (result === undefined) return;
		if (result.topics !== undefined) {
			const block = result.blockNumber;
			this.requestScan(typeof block === 'string' ? BigInt(block) : undefined);
		} else if (result.number !== undefined) {
			this.lastBlockAt = this.deps.now();
			this.reconnects = 0;
		}
	}

	private closeSocket(): void {
		const socket = this.socket;
		this.socket = undefined;
		socket?.close();
	}

	private reconnect(socket: SocketLike, reason: string): void {
		if (socket !== this.socket || this.stopped) return;
		this.closeSocket();
		const delay = Math.min(RECONNECT_DELAY_MS * 2 ** this.reconnects, RECONNECT_MAX_DELAY_MS);
		this.reconnects += 1;
		this.deps.warn(`Arc Payment Trigger reconnects in ${delay / 1000}s: ${reason}.`);
		void this.deps.sleep(delay).then(() => this.connect());
	}
}
