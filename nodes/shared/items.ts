/** Runs one thing per input item, in order, and reports failures the way n8n does. */
import { NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { attempt } from '../../src/core/rpc';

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
		const { message, transactionHash } = done.error as {
			message: string;
			transactionHash?: string;
		};
		if (!context.continueOnFail()) {
			throw new NodeOperationError(context.getNode(), message, {
				itemIndex,
				description: describeSoFar(),
			});
		}
		results.push({
			json: { error: message, ...(transactionHash === undefined ? {} : { transactionHash }) },
			pairedItem: { item: itemIndex },
		});
	}
	return results;
}
