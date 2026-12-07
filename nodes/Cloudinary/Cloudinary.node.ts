import {
	INodeType,
	INodeTypeDescription,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	JsonObject,
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
} from 'n8n-workflow';
import { cloudinaryProperties } from './descriptions';
import {
	MediaGenerationErrorDetails,
	creditsExhaustedDetails,
	creditsExhaustedSkipError,
} from './mediaGeneration.client';
import { operationHandlers } from './operations';
import { CREDENTIAL_TYPE, CloudinaryCredentials } from './operations/types';

export class Cloudinary implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Cloudinary',
		name: 'cloudinary',
		icon: { light: 'file:cloudinary.svg', dark: 'file:cloudinary.dark.svg' },
		group: ['transform'],
		// v1 exposed the Video Player as flat `player*` params; v2 regrouped them into
		// collections (see widget.fields.ts). Both schemas ship side by side, gated by
		// `@version` in displayOptions, so workflows saved against v1 keep their settings.
		// New nodes default to v2. → docs/backwards-compat.md
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		// Read by both humans (node tooltip in the editor) and LLMs (tool schema when this
		// node is invoked via an AI Agent — see `usableAsTool` below). Keep it concise,
		// imperative, and capability-focused so agents pick the right operation.
		// https://docs.n8n.io/advanced-ai/examples/understand-tools/
		description: 'Upload images and videos, generate images with AI from text prompts or reference images, build optimized transformation and delivery URLs, generate video players, and manage, search, tag, and edit metadata in your Cloudinary media library',
		documentationUrl: 'https://cloudinary.com/documentation/n8n_integration',
		usableAsTool: true,
		defaults: {
			name: 'Cloudinary',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: CREDENTIAL_TYPE,
				required: true,
			},
		],
		properties: cloudinaryProperties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		const credentials = await this.getCredentials(CREDENTIAL_TYPE);
		const creds: CloudinaryCredentials = {
			cloudName: credentials.cloudName as string,
			apiKey: credentials.apiKey as string,
			apiSecret: credentials.apiSecret as string,
			privateCdn: (credentials.privateCdn as boolean) ?? false,
			secureDistribution: (credentials.secureDistribution as string) ?? '',
		};

		// Set once an item hits the Image Generation credit wall (429 MG_00602). Later
		// generate items in the same run fail the same way without a request — the
		// answer cannot change mid-run. Only reachable under Continue On Fail; without
		// it the first error already ends the execution.
		let creditsExhausted: MediaGenerationErrorDetails | undefined;

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;

				if (creditsExhausted && CREDIT_CONSUMING_OPERATIONS.has(`${resource}:${operation}`)) {
					throw creditsExhaustedSkipError(this, i, creditsExhausted);
				}

				const handler = operationHandlers[`${resource}:${operation}`];
				if (!handler) {
					throw new NodeOperationError(
						this.getNode(),
						`Unsupported operation: ${resource}/${operation}`,
						{ itemIndex: i },
					);
				}

				const results = await handler(this, i, creds);
				for (const json of results) {
					returnData.push({ json, pairedItem: i });
				}
			} catch (error) {
				creditsExhausted = creditsExhaustedDetails(error) ?? creditsExhausted;
				if (this.continueOnFail()) {
					returnData.push({ json: errorItemJson(error), pairedItem: i });
					continue;
				}
				// Both constructors pass an already-wrapped error of their own type
				// through untouched, so handler-thrown errors keep their context.
				if (error instanceof NodeApiError) {
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex: i });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}

/** Operations that spend Image Generation credits (polling a task does not). */
const CREDIT_CONSUMING_OPERATIONS = new Set(['generate:textToImage', 'generate:imageToImage']);

/**
 * The item emitted for a failed input under Continue On Fail. `error` (the message) is
 * what it always was; the rest is additive, present only when known, so a workflow can
 * route on it — e.g. an IF on `credits_exhausted` that alerts someone instead of a
 * schedule failing silently every hour.
 */
export const errorItemJson = (error: any): IDataObject => {
	const json: IDataObject = { error: error?.message };
	if (error instanceof NodeApiError) {
		if (error.description) json.description = error.description;
		if (error.httpCode) json.http_code = error.httpCode;
		const details = error.context?.mediaGeneration as IDataObject | undefined;
		if (details) Object.assign(json, details);
	}
	return json;
};
