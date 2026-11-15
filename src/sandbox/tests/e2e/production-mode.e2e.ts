import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { FastifyPluginAsync } from 'fastify';
import { Type } from '@sinclair/typebox';
import { vampifySetupE2E } from "@vampify/test";
import { VAMPIFY_LITERALS } from '@vampify/literals';
import { VAMPIFY_DEBUG_MSG } from '@/core/vampify-literals.js';
import { vampifyApp } from "@/sandbox/app.js";
import { ROUTE_ENDPOINTS } from '../../literals.js';


/**
 * What production hides from responses.
 *
 * The mode checks (vampifyIsProdMode/DevMode/TestMode) read NODE_ENV on every call,
 * so the app boots in test mode and NODE_ENV is switched to production afterwards.
 * node --test runs each file in its own process, so this does not leak into other suites.
 */

const SECRET = 'secret-internal-detail';

const mock_routes: FastifyPluginAsync = async (fastify) =>
{
  fastify.get('/test-prod/abort-404', async (req) => req.vampifyAbort(false, 404, `${SECRET} 404`, { secret: SECRET }));
  fastify.get('/test-prod/abort-500', async (req) => req.vampifyAbort(false, 500, `${SECRET} 500`, { secret: SECRET }));
  fastify.get('/test-prod/throw-generic', async () => { throw new Error(SECRET); });

  fastify.get('/test-prod/db-dup', async () =>
  {
    throw Object.assign(new Error(`Duplicate entry '${SECRET}' for key 'm_email'`), { code: 'ER_DUP_ENTRY', errno: 1062 });
  });

  fastify.get('/test-prod/validation/:id', { schema: { params: Type.Object({ id: Type.Number() }) } }, async () => ({ ok: true }));

  fastify.get('/test-prod/auth', { preHandler: [fastify.vampifyAuth] }, async () => ({ ok: true }));
  fastify.get('/test-prod/service', { preHandler: [fastify.vampifyServiceAuth] }, async () => ({ ok: true }));
};


describe('Production Mode Tests', () =>
{
  const e2e_suite = vampifySetupE2E(vampifyApp, mock_routes);

  // Runs after vampifySetupE2E()'s boot hook (hooks run in registration order).
  const savedNodeEnv = process.env.NODE_ENV;
  before(() => { process.env.NODE_ENV = 'production'; });
  after(() => { process.env.NODE_ENV = savedNodeEnv; });

  const get = (url: string, headers: Record<string, string> = {}) =>
    e2e_suite.fastify.inject({ method: 'GET', url, headers });

  const assertNoSecret = (payload: string) =>
    assert.ok(!payload.includes(SECRET), `the response leaks internal details: ${payload}`);


  test('the app is in production mode', () =>
  {
    assert.strictEqual(e2e_suite.fastify.vampifyIsProdMode(), true);
    assert.strictEqual(e2e_suite.fastify.vampifyIsTestMode(), false);
  });


  test('vampifyAbort() 4xx replies with the reason code, without the debug message or payload', async () =>
  {
    const res = await get('/test-prod/abort-404');

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res.json().error, 'Not Found');
    assert.strictEqual(res.json().message, VAMPIFY_DEBUG_MSG.REASON.NOT_FOUND);
    assert.strictEqual(res.json().details, undefined);
    assertNoSecret(res.payload);
  });


  // The error handler masks every 5xx message in production, so the reason code set by vampifyAbort() is replaced too.
  test('vampifyAbort() 5xx replies with a generic message, without the debug message, payload or stack', async () =>
  {
    const res = await get('/test-prod/abort-500');

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.json().message, 'Internal Server Error');
    assert.strictEqual(res.json().details, undefined);
    assert.deepStrictEqual(res.json().stack, {});
    assertNoSecret(res.payload);
  });


  test('an unhandled error replies with a generic 500, without its message or stack', async () =>
  {
    const res = await get('/test-prod/throw-generic');

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.json().error, 'Internal Server Error');
    assert.strictEqual(res.json().message, 'Internal Server Error');
    assert.deepStrictEqual(res.json().stack, {});
    assertNoSecret(res.payload);
  });


  test('a mapped database error replies without the driver message', async () =>
  {
    const res = await get('/test-prod/db-dup');

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.json().message, 'This record already exists.');
    assert.strictEqual(res.json().details, '');
    assertNoSecret(res.payload);
  });


  test('validation errors still send their details (they describe the client\'s own input)', async () =>
  {
    const res = await get('/test-prod/validation/not-a-number');

    assert.strictEqual(res.statusCode, 400);
    assert.ok(Array.isArray(res.json().details));
  });


  test('vampifyAuth rejections reply with a plain "Unauthorized"', async () =>
  {
    // No token.
    const guest = await get('/test-prod/auth');
    assert.strictEqual(guest.statusCode, 401);
    assert.strictEqual(guest.json().message, 'Unauthorized');

    // Footprint mismatch (the dev message would say "Footprint verification failed").
    const login  = await get(ROUTE_ENDPOINTS.CREDENTIALS.ROOT, { 'user-agent': 'browser-a' });
    const header = login.headers['set-cookie'];
    const cookie = Array.isArray(header) ? header[0] : header;
    assert.ok(cookie);

    const stolen = await get('/test-prod/auth', { cookie, 'user-agent': 'browser-b' });
    assert.strictEqual(stolen.statusCode, 401);
    assert.strictEqual(stolen.json().message, 'Unauthorized');
  });


  test('vampifyServiceAuth rejections reply with production messages', async () =>
  {
    const missing = await get('/test-prod/service');
    assert.strictEqual(missing.statusCode, 401);
    assert.strictEqual(missing.json().message, 'Unauthorized');

    const saved = process.env.LOG_SHIPPER_KEY;
    delete process.env.LOG_SHIPPER_KEY;

    try
    {
      const noEnv = await get('/test-prod/service', { [VAMPIFY_LITERALS.X_SERVICE_API_KEY]: 'any-key' });
      assert.strictEqual(noEnv.statusCode, 500);
      assert.strictEqual(noEnv.json().message, 'Internal Server Error'); // 5xx messages are masked by the error handler
      assert.ok(!noEnv.payload.includes('LOG_SHIPPER_KEY'), 'the env var name is not leaked');
    }

    finally
    {
      process.env.LOG_SHIPPER_KEY = saved;
    }
  });
});
