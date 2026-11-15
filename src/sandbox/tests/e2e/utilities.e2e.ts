import { test, describe } from 'node:test';
import assert from 'node:assert';
import { vampifySetupE2E } from "@vampify/test";
import { vampifyApp } from "../../app.js";
import { ROUTE_ENDPOINTS } from '../../literals.js';
import { VAMPIFY_DEBUG_MSG } from '@/core/vampify-literals.js';
import { FastifyPluginAsync } from 'fastify';


// What the runBeforeAbort() callbacks and the route code after vampifyAbort() did, in order.
const events: string[] = [];

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

const mock_routes: FastifyPluginAsync = async (fastify) =>
{
    fastify.get('/test-abort/sync-callback', async (req) =>
    {
        req.vampifyAbort(false, 409, 'sync callback abort', { id: 1 }, () => { events.push('callback'); });
        events.push('after abort');
        return { ok: true };
    });

    fastify.get('/test-abort/async-callback', async (req) =>
    {
        await req.vampifyAbort(false, 409, 'async callback abort', { id: 2 }, async () =>
        {
            await tick();
            events.push('callback');
        });
        events.push('after abort');
        return { ok: true };
    });

    fastify.get('/test-abort/truthy', async (req) =>
    {
        const value = req.vampifyAbort({ found: true }, 404, 'never thrown', undefined, () => { events.push('callback'); });
        events.push('after abort');
        return value;
    });

    fastify.get('/test-abort/unknown-status', async (req) => req.vampifyAbort(0, 418, 'unmapped status'));
    fastify.get('/test-abort/non-error-status', async (req) => req.vampifyAbort(null, 200, 'not an error status'));
};


describe('Utilities Tests', () => 
{
    const e2e_suite = vampifySetupE2E(vampifyApp, mock_routes);

    const get = (url: string) => { events.length = 0; return e2e_suite.fastify.inject({ method: 'GET', url }); };

    test(`Dynamic Abortion Test - ${ROUTE_ENDPOINTS.UTILITIES.ABORT_ENDPOINT}`, async () =>
    {
        // A list with all the available status (@see @/core/vampify-literals.js VAMPIFY_DEBUG_MSG object').
        const statusToTest = [400, 401, 403, 404, 409, 413, 422, 429, 500, 503];

        // For each status code.
        for (const status of statusToTest)
        {
            // Create a debug message.
            const debug_msg = `Testing failure for status ${status}`;
            
            // Execute the request.
            const response = await e2e_suite.fastify.inject(
            {
                method  : 'POST',
                url     : ROUTE_ENDPOINTS.UTILITIES.ABORT_ENDPOINT,
                payload :
                {
                    status      : status,
                    debug_msg   : debug_msg,
                    payload     : { test: "data" }
                }
            });

            // Get the response object and check the call.
            assert.strictEqual(response.statusCode, status);
            const body = JSON.parse(response.body);

            // Get the response status message.
            const expectedMsg = e2e_suite.fastify.vampifyIsProdMode()
                ? (VAMPIFY_DEBUG_MSG.REASON as any)[response.statusMessage.replace(/ /g, '_').toUpperCase()] || body.message
                : debug_msg;

            // Check if the response message is what we send.
            assert.strictEqual(body.message, expectedMsg);
        }
    });


    test('vampifyAbort() sends its payload as details in test mode', async () =>
    {
        const response = await e2e_suite.fastify.inject(
        {
            method  : 'POST',
            url     : ROUTE_ENDPOINTS.UTILITIES.ABORT_ENDPOINT,
            payload : { status: 400, debug_msg: 'with details', payload: { test: 'data' } }
        });

        assert.strictEqual(response.statusCode, 400);
        assert.deepStrictEqual(response.json().details, { test: 'data' });
    });


    test('a sync runBeforeAbort() runs before the throw, and the route code after vampifyAbort() does not run', async () =>
    {
        const response = await get('/test-abort/sync-callback');

        assert.strictEqual(response.statusCode, 409);
        assert.strictEqual(response.json().message, 'sync callback abort');
        assert.deepStrictEqual(events, ['callback']);
    });


    test('an async runBeforeAbort() is awaited before the throw', async () =>
    {
        const response = await get('/test-abort/async-callback');

        assert.strictEqual(response.statusCode, 409);
        assert.strictEqual(response.json().message, 'async callback abort');
        assert.deepStrictEqual(response.json().details, { id: 2 });
        assert.deepStrictEqual(events, ['callback']);
    });


    test('a truthy condition returns it, without running runBeforeAbort()', async () =>
    {
        const response = await get('/test-abort/truthy');

        assert.strictEqual(response.statusCode, 200);
        assert.deepStrictEqual(response.json(), { found: true });
        assert.deepStrictEqual(events, ['after abort']);
    });


    test('any falsy condition aborts, and a status outside the reason table still keeps its code', async () =>
    {
        const response = await get('/test-abort/unknown-status');

        assert.strictEqual(response.statusCode, 418);
        assert.strictEqual(response.json().error, "I'm a Teapot");
        assert.strictEqual(response.json().message, 'unmapped status');
    });


    test('a non-error status (e.g. 200) is turned into a 500 instead of an error body with a 2xx', async () =>
    {
        const response = await get('/test-abort/non-error-status');

        assert.strictEqual(response.statusCode, 500);
        assert.strictEqual(response.json().message, 'not an error status');
    });
});
