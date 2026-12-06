import { describe, it, expect } from 'vitest';
import { NodeApiError, type IDataObject } from 'n8n-workflow';
import { Cloudinary } from './Cloudinary.node';
import { makeCtx } from './operations/testHelpers';

const node = new Cloudinary();

describe('Cloudinary.execute dispatch', () => {
	it('routes resource:operation to the matching handler and wraps results with pairedItem', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'admin', operation: 'getMetadataFields' },
		});
		http.mockResolvedValue({ fields: [] });

		const [out] = await node.execute.call(ctx);

		expect(out).toEqual([{ json: { fields: [] }, pairedItem: 0 }]);
		expect(http).toHaveBeenCalledTimes(1);
	});

	it('throws on an unsupported resource:operation pair', async () => {
		const { ctx } = makeCtx({ params: { resource: 'admin', operation: 'nope' } });

		await expect(node.execute.call(ctx)).rejects.toThrow('Unsupported operation: admin/nope');
	});

	it('pushes a per-item error instead of throwing when continueOnFail is true', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'admin', operation: 'getMetadataFields' },
			continueOnFail: true,
		});
		http.mockRejectedValue(new Error('boom'));

		const [out] = await node.execute.call(ctx);

		expect(out).toEqual([{ json: { error: 'boom' }, pairedItem: 0 }]);
	});

	it('processes every input item', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'admin', operation: 'getMetadataFields' },
			items: [{ json: {} }, { json: {} }, { json: {} }] as IDataObject[] as never,
		});
		http.mockResolvedValue({ ok: true });

		const [out] = await node.execute.call(ctx);

		expect(http).toHaveBeenCalledTimes(3);
		expect(out).toHaveLength(3);
		expect(out.map((r) => r.pairedItem)).toEqual([0, 1, 2]);
	});
});

describe('Image Generation credit wall', () => {
	const WALL_BODY = {
		error: { category: 'rate_limit_error', code: 'MG_00602', message: 'Generation limit exceeded' },
		limits: { addons_quota: [{ type: 'image_generation', used_by_request: 0, remaining: 0, limit: 50 }] },
		notices: [{ severity: 'blocking', text: 'Your Image Generation credits are used up (50 of 50).' }],
		request_id: 'req-wall',
	};
	const THREE = [{ json: {} }, { json: {} }, { json: {} }] as IDataObject[] as never;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const wallError = (ctx: any) =>
		new NodeApiError(
			ctx.getNode(),
			Object.assign(new Error('Request failed with status code 429'), {
				response: { status: 429, data: WALL_BODY },
			}) as never,
		);

	it('skips the remaining generate items without calling the API', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'generate', operation: 'textToImage', prompt: 'x' },
			items: THREE,
			continueOnFail: true,
		});
		http.mockRejectedValueOnce(wallError(ctx));

		const [out] = await node.execute.call(ctx);

		expect(http).toHaveBeenCalledTimes(1);
		expect(out).toHaveLength(3);
		expect(out.map((r) => r.pairedItem)).toEqual([0, 1, 2]);
		expect(out[0].json).toMatchObject({
			error: 'MG_00602: Generation limit exceeded',
			code: 'MG_00602',
			http_code: '429',
			request_id: 'req-wall',
			notices: WALL_BODY.notices,
			credits_exhausted: true,
		});
		expect(out[0].json).not.toHaveProperty('skipped');
		for (const item of out.slice(1)) {
			expect(item.json).toMatchObject({
				code: 'MG_00602',
				http_code: '429',
				credits_exhausted: true,
				skipped: true,
			});
			expect(item.json.description).toContain('Skipped without calling the API');
		}
	});

	it('recognises the wall on 402 Payment Required as well as 429', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'generate', operation: 'textToImage', prompt: 'x' },
			items: THREE,
			continueOnFail: true,
		});
		http.mockRejectedValueOnce(
			new NodeApiError(
				ctx.getNode(),
				Object.assign(new Error('Request failed with status code 402'), {
					response: { status: 402, data: WALL_BODY },
				}) as never,
			),
		);

		const [out] = await node.execute.call(ctx);

		expect(http).toHaveBeenCalledTimes(1);
		expect(out[0].json).toMatchObject({ http_code: '402', credits_exhausted: true });
		expect(out[2].json).toMatchObject({ credits_exhausted: true, skipped: true });
	});

	it('keeps calling the API after an error that is not the credit wall', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'generate', operation: 'textToImage', prompt: 'x' },
			items: THREE,
			continueOnFail: true,
		});
		http.mockRejectedValueOnce(new Error('boom'));

		const [out] = await node.execute.call(ctx);

		expect(http).toHaveBeenCalledTimes(3);
		expect(out[0].json).toMatchObject({ error: 'boom', credits_exhausted: false });
	});

	it('still polls tasks after the wall: Get Generation Task spends no credits', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'generate', operation: 'getTask', task_id: 'abc123' },
			items: THREE,
			continueOnFail: true,
		});
		http.mockRejectedValueOnce(wallError(ctx));

		await node.execute.call(ctx);

		expect(http).toHaveBeenCalledTimes(3);
	});

	it('throws the wall error as before without Continue On Fail', async () => {
		const { ctx, http } = makeCtx({
			params: { resource: 'generate', operation: 'textToImage', prompt: 'x' },
			items: THREE,
		});
		http.mockRejectedValueOnce(wallError(ctx));

		const err = await node.execute.call(ctx).catch((e) => e);

		expect(err).toBeInstanceOf(NodeApiError);
		expect(err.message).toBe('MG_00602: Generation limit exceeded');
		expect(http).toHaveBeenCalledTimes(1);
	});
});
