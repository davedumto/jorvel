/** Runs one thing per input item, in order, and reports failures the way n8n does. */
import { NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { attempt } from '../core/rpc';

/**
 * A field of an n8n collection: undefined only when it was not added. One that was added and holds
 * nothing, such as an expression with no result, comes out empty, so that it can be refused.
 */
export function addedField(fields: IDataObject, name: string): unknown {
	return name in fields ? (fields[name] ?? '') : undefined;
}

export async function forEachItem(
	context: IExecuteFunctions,
	run: (itemIndex: number) => Promise<IDataObject>,
	/** What to tell the user beside a failure, such as what was already done. */
	describeSoFar: () => string | undefined = () => undefined,
): Promise<INodeExecutionData[]> {
	const results: INodeExecutionData[] = [];
	for (let itemIndex = 0; itemIndex < context.getInputData().length; itemIndex += 1) {
		const done = await attempt(() => run(itemIndex));
		if (done.ok) {
			results.push({ json: done.value, pairedItem: { item: itemIndex } });
			continue;
		}
		const { message, transactionHash, blockedBy } = done.error as {
			message: string;
			transactionHash?: string;
			blockedBy?: string;
		};
		if (!context.continueOnFail()) {
			throw new NodeOperationError(context.getNode(), message, {
				itemIndex,
				description: describeSoFar(),
			});
		}
		results.push({
			json: {
				error: message,
				...(transactionHash === undefined ? {} : { transactionHash }),
				...(blockedBy === undefined ? {} : { blockedBy }),
			},
			pairedItem: { item: itemIndex },
		});
	}
	return results;
}
