import type { ICredentialTestFunctions, INodeCredentialTestResult } from 'n8n-workflow';

// Stub: reports an error rather than claim a connection it has not checked.
export async function testArcAccount(
	this: ICredentialTestFunctions,
): Promise<INodeCredentialTestResult> {
	return { status: 'Error', message: 'Testing an Arc account is not built yet' };
}
