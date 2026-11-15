import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { Writable } from 'node:stream';
import path from 'node:path';
import dotenv from 'dotenv';
import Fastify, { FastifyPluginAsync } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { VampifyInstance, VAMPIFY_LITERALS } from '@vampify/literals';
import { vampifyApp } from '@/sandbox/app.js';
import { ROUTE_ENDPOINTS } from '../../literals.js';


/**
 * vampifySetupE2E() uses the env logger config (LOGGING=false in .env.test),
 * so this suite boots its own instance with a logger that writes into memory.
 */

const ROUTE_LOGGED_IN = '/test-logging/user-route';
const ROUTE_SERVICE   = '/test-logging/service-route';
const ROUTE_GUEST     = '/test-logging/guest-route';
const ROUTE_TWICE     = '/test-logging/double-auth-route';

// Rejections: each test hits its own url, because linesOf() finds a request by its url.
const ROUTE_AUTH_GUEST     = '/test-logging/auth-guest';
const ROUTE_AUTH_INVALID   = '/test-logging/auth-invalid';
const ROUTE_AUTH_FOOTPRINT = '/test-logging/auth-footprint';
const ROUTE_ABORT_4XX      = '/test-logging/abort-4xx';
const ROUTE_ABORT_5XX      = '/test-logging/abort-5xx';
const ROUTE_THROW_4XX      = '/test-logging/throw-4xx';
const ROUTE_SERVICE_NO_HEADER = '/test-logging/service-no-header';
const ROUTE_SERVICE_WRONG_KEY = '/test-logging/service-wrong-key';
const ROUTE_SERVICE_NO_ENV    = '/test-logging/service-no-env';
const ROUTE_DB_KNOWN          = '/test-logging/db-known';
const ROUTE_DB_UNKNOWN        = '/test-logging/db-unknown';

// pino levels.
const INFO  = 30;
const WARN  = 40;
const ERROR = 50;

const mock_routes: FastifyPluginAsync = async (fastify) =>
{
  fastify.get(ROUTE_LOGGED_IN, { preHandler: [fastify.vampifyAuth] }, async (req) =>
  {
    req.log.info('route log line');
    return { ok: true };
  });

  fastify.get(ROUTE_SERVICE, { preHandler: [fastify.vampifyServiceAuth] }, async (req) =>
  {
    req.log.info('route log line');
    return { ok: true };
  });

  fastify.get(ROUTE_GUEST, async (req) =>
  {
    req.log.info('route log line');
    return { ok: true };
  });

  for (const url of [ROUTE_AUTH_GUEST, ROUTE_AUTH_INVALID, ROUTE_AUTH_FOOTPRINT])
  {
    fastify.get(url, { preHandler: [fastify.vampifyAuth] }, async () => ({ ok: true }));
  }

  fastify.get(ROUTE_ABORT_4XX, async (req) => req.vampifyAbort(false, 404, 'abort 4xx test', { id: 1 }));
  fastify.get(ROUTE_ABORT_5XX, async (req) => req.vampifyAbort(false, 503, 'abort 5xx test', { id: 2 }));
  fastify.get(ROUTE_THROW_4XX, async () => { throw fastify.httpErrors.notFound('plain 4xx test'); });

  for (const url of [ROUTE_SERVICE_NO_HEADER, ROUTE_SERVICE_WRONG_KEY, ROUTE_SERVICE_NO_ENV])
  {
    fastify.get(url, { preHandler: [fastify.vampifyServiceAuth] }, async () => ({ ok: true }));
  }

  fastify.get(ROUTE_DB_KNOWN, async () =>
  {
    throw Object.assign(new Error("Duplicate entry 'a' for key 'b'"), { code: 'ER_DUP_ENTRY', errno: 1062, sql: 'INSERT ...' });
  });

  fastify.get(ROUTE_DB_UNKNOWN, async () =>
  {
    throw Object.assign(new Error('Something new went wrong'), { code: 'ER_SOMETHING_UNMAPPED', errno: 9999, sql: 'SELECT ...' });
  });

  // vampifyAuth runs twice in the same request.
  fastify.get(ROUTE_TWICE, { preHandler: [fastify.vampifyAuth, fastify.vampifyAuth] }, async (req) =>
  {
    req.log.info('route log line');
    return { ok: true };
  });
};


describe('Logging Tests', () =>
{
  let fastify: VampifyInstance;
  const lines: any[] = [];

  // Collect every pino JSON line. The raw text is kept in __raw, because
  // JSON.parse() silently merges duplicate keys.
  const stream = new Writable(
  {
    write(chunk, _encoding, callback)
    {
      for (const line of chunk.toString().split('\n'))
      {
        if (line.trim()) lines.push({ ...JSON.parse(line), __raw: line });
      }
      callback();
    }
  });

  // Login through the sandbox route (signs user_id "1") and return the cookie.
  const login = async (): Promise<string> =>
  {
    const loginRes = await fastify.inject({ method: 'GET', url: ROUTE_ENDPOINTS.CREDENTIALS.ROOT });
    const cookie   = loginRes.headers['set-cookie'];
    assert.ok(cookie, 'Login should return a set-cookie header');
    return Array.isArray(cookie) ? cookie[0] : cookie;
  };

  // Return all the log lines of the request that hit the given url.
  const linesOf = (url: string): any[] =>
  {
    const incoming = lines.find((l) => l.msg === 'incoming request' && l.req?.url === url);
    assert.ok(incoming, `No 'incoming request' log line for ${url}`);
    return lines.filter((l) => l.reqId === incoming.reqId);
  };

  // 'request completed' is logged in onResponse, which can run after inject() resolves.
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  before(async () =>
  {
    dotenv.config({ path: path.join(process.cwd(), '.env.test'), quiet: true });

    fastify = Fastify({ logger: { level: 'info', stream } }).withTypeProvider<TypeBoxTypeProvider>();
    await fastify.register(vampifyApp);
    await fastify.register(mock_routes);
    await fastify.ready();
  });

  after(async () =>
  {
    if (fastify) await fastify.close();
  });


  test('Authenticated request log lines carry the vampify_user_id', async () =>
  {
    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_LOGGED_IN,
      headers: { cookie: await login() }
    });
    await flush();

    assert.strictEqual(res.statusCode, 200);

    const reqLines  = linesOf(ROUTE_LOGGED_IN);
    const routeLine = reqLines.find((l) => l.msg === 'route log line');
    const completed = reqLines.find((l) => l.msg === 'request completed');
    const incoming  = reqLines.find((l) => l.msg === 'incoming request');

    // The sandbox login route signs user_id "1".
    assert.strictEqual(routeLine?.vampify_user_id, '1', 'Route log line should carry vampify_user_id');
    assert.strictEqual(completed?.vampify_user_id, '1', "'request completed' (reply.log) should carry vampify_user_id");

    // Logged before authentication, so it cannot know the user.
    assert.strictEqual(incoming?.vampify_user_id, undefined);
    assert.strictEqual(incoming?.req?.userId, undefined);
  });


  test('Service-key requests bind no vampify_user_id', async () =>
  {
    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_SERVICE,
      headers: { [VAMPIFY_LITERALS.X_SERVICE_API_KEY]: process.env.LOG_SHIPPER_KEY }
    });
    await flush();

    assert.strictEqual(res.statusCode, 200);
    for (const line of linesOf(ROUTE_SERVICE)) assert.strictEqual(line.vampify_user_id, undefined);
  });


  test('Guest requests bind no vampify_user_id', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_GUEST });
    await flush();

    assert.strictEqual(res.statusCode, 200);
    for (const line of linesOf(ROUTE_GUEST)) assert.strictEqual(line.vampify_user_id, undefined);
  });


  test('Running vampifyAuth twice binds vampify_user_id only once', async () =>
  {
    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_TWICE,
      headers: { cookie: await login() }
    });
    await flush();

    assert.strictEqual(res.statusCode, 200);

    const reqLines = linesOf(ROUTE_TWICE);
    const bound    = reqLines.filter((l) => l.msg === 'route log line' || l.msg === 'request completed');
    assert.strictEqual(bound.length, 2);

    for (const line of bound)
    {
      assert.strictEqual(line.vampify_user_id, '1');

      // Count the key in the raw text: a duplicate would be merged away by JSON.parse().
      const occurrences = line.__raw.split('"vampify_user_id"').length - 1;
      assert.strictEqual(occurrences, 1, `vampify_user_id should appear once in: ${line.__raw}`);
    }
  });


  // ==========================================
  // Rejections: log level & no duplicate logs
  // ==========================================

  // The log lines of a request at or above a level, without Fastify's own request/response lines.
  const atLeast = (url: string, level: number) =>
    linesOf(url).filter((l) => l.level >= level && l.msg !== 'incoming request' && l.msg !== 'request completed');


  test('A guest (no cookie) rejected by vampifyAuth logs one info line, no warning or error', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_AUTH_GUEST });
    await flush();

    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.json().error, 'Unauthorized');

    assert.deepStrictEqual(atLeast(ROUTE_AUTH_GUEST, WARN), [], 'no warn/error lines for a guest');

    const info = atLeast(ROUTE_AUTH_GUEST, INFO);
    assert.strictEqual(info.length, 1, `expected 1 info line, got: ${JSON.stringify(info.map((l) => l.msg))}`);
    assert.match(info[0].msg, /No Authorization was found in request\.cookies/);
  });


  test('An invalid token logs one warning, no error', async () =>
  {
    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_AUTH_INVALID,
      headers: { cookie: `${VAMPIFY_LITERALS.PAYLOAD_COOKIE_NAME}=not-a-jwt` }
    });
    await flush();

    assert.strictEqual(res.statusCode, 401);
    assert.deepStrictEqual(atLeast(ROUTE_AUTH_INVALID, ERROR), []);

    const warn = atLeast(ROUTE_AUTH_INVALID, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.match(warn[0].msg, /^vampifyAuthenticate\(\) failed/);
  });


  test('A footprint mismatch logs one warning, no error', async () =>
  {
    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_AUTH_FOOTPRINT,
      headers: { cookie: await login(), 'user-agent': 'another-browser' }
    });
    await flush();

    assert.strictEqual(res.statusCode, 401);
    assert.deepStrictEqual(atLeast(ROUTE_AUTH_FOOTPRINT, ERROR), []);

    const warn = atLeast(ROUTE_AUTH_FOOTPRINT, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.match(warn[0].msg, /footprint/);
  });


  test('A vampifyAbort() 4xx logs one warning (with its payload), not a second line from the error handler', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_ABORT_4XX });
    await flush();

    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(atLeast(ROUTE_ABORT_4XX, ERROR), []);

    const warn = atLeast(ROUTE_ABORT_4XX, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.strictEqual(warn[0].msg, 'abort 4xx test');
    assert.deepStrictEqual(warn[0].payload, { id: 1 });
  });


  test('A vampifyAbort() 5xx logs one error, not a second one from the error handler', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_ABORT_5XX });
    await flush();

    assert.strictEqual(res.statusCode, 503);

    const errors = atLeast(ROUTE_ABORT_5XX, WARN);
    assert.strictEqual(errors.length, 1, `expected 1 line, got: ${JSON.stringify(errors.map((l) => l.msg))}`);
    assert.strictEqual(errors[0].level, ERROR);
    assert.strictEqual(errors[0].msg, 'abort 5xx test');
  });


  test('A thrown 4xx (not vampifyAbort) is logged once by the error handler, as a warning', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_THROW_4XX });
    await flush();

    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(atLeast(ROUTE_THROW_4XX, ERROR), []);

    const warn = atLeast(ROUTE_THROW_4XX, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.strictEqual(warn[0].msg, '[HTTP ERROR]: plain 4xx test');
  });


  test('vampifyServiceAuth without the key header logs one warning, no error', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_SERVICE_NO_HEADER });
    await flush();

    assert.strictEqual(res.statusCode, 401);
    assert.deepStrictEqual(atLeast(ROUTE_SERVICE_NO_HEADER, ERROR), []);

    const warn = atLeast(ROUTE_SERVICE_NO_HEADER, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.match(warn[0].msg, /^Missing /);
  });


  test('vampifyServiceAuth with a wrong key logs one warning, no error', async () =>
  {
    const expected = process.env.LOG_SHIPPER_KEY ?? '';

    // Same length (the timingSafeEqual path) but a different value.
    const wrong = expected.length > 0 ? (expected[0] === 'x' ? 'y' : 'x') + expected.slice(1) : 'wrong';

    const res = await fastify.inject(
    {
      method : 'GET',
      url    : ROUTE_SERVICE_WRONG_KEY,
      headers: { [VAMPIFY_LITERALS.X_SERVICE_API_KEY]: wrong }
    });
    await flush();

    assert.strictEqual(res.statusCode, 401);
    assert.deepStrictEqual(atLeast(ROUTE_SERVICE_WRONG_KEY, ERROR), []);

    const warn = atLeast(ROUTE_SERVICE_WRONG_KEY, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.match(warn[0].msg, /^Invalid API Key/);
  });


  test('vampifyServiceAuth without LOG_SHIPPER_KEY on the server logs one error', async () =>
  {
    const saved = process.env.LOG_SHIPPER_KEY;
    delete process.env.LOG_SHIPPER_KEY;

    try
    {
      const res = await fastify.inject(
      {
        method : 'GET',
        url    : ROUTE_SERVICE_NO_ENV,
        headers: { [VAMPIFY_LITERALS.X_SERVICE_API_KEY]: 'any-key' }
      });
      await flush();

      assert.strictEqual(res.statusCode, 500);

      const lines = atLeast(ROUTE_SERVICE_NO_ENV, WARN);
      assert.strictEqual(lines.length, 1, `expected 1 line, got: ${JSON.stringify(lines.map((l) => l.msg))}`);
      assert.strictEqual(lines[0].level, ERROR);
      assert.match(lines[0].msg, /LOG_SHIPPER_KEY is not set/);
    }

    finally
    {
      process.env.LOG_SHIPPER_KEY = saved;
    }
  });


  test('A mapped database error (409) logs one warning, no error', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_DB_KNOWN });
    await flush();

    assert.strictEqual(res.statusCode, 409);
    assert.deepStrictEqual(atLeast(ROUTE_DB_KNOWN, ERROR), []);

    const warn = atLeast(ROUTE_DB_KNOWN, WARN);
    assert.strictEqual(warn.length, 1, `expected 1 warn line, got: ${JSON.stringify(warn.map((l) => l.msg))}`);
    assert.strictEqual(warn[0].msg, 'Database Error Intercepted');
    assert.strictEqual(warn[0].dbCode, 'ER_DUP_ENTRY');
  });


  test('An unmapped database error logs one error (with its code), not a warning too', async () =>
  {
    const res = await fastify.inject({ method: 'GET', url: ROUTE_DB_UNKNOWN });
    await flush();

    assert.strictEqual(res.statusCode, 500);

    const lines = atLeast(ROUTE_DB_UNKNOWN, WARN);
    assert.strictEqual(lines.length, 1, `expected 1 line, got: ${JSON.stringify(lines.map((l) => l.msg))}`);
    assert.strictEqual(lines[0].level, ERROR);
    assert.match(lines[0].msg, /^\[INTERNAL SERVER ERROR\]/);
    assert.strictEqual(lines[0].err?.code, 'ER_SOMETHING_UNMAPPED');
  });
});
