import { test, describe} from 'node:test';
import assert from 'node:assert';
import { vampifySetupE2E } from "@vampify/test";
import {vampifyApp} from "@/sandbox/app.js";
import { FastifyPluginAsync } from 'fastify';
import { Type } from '@sinclair/typebox';
import { usersTable } from '@/sandbox/db/schema.js';
import { sql } from 'drizzle-orm';

const newUser = (email: string) => ({ email, password: "123", verification_hash: "hash", is_verified: true });


const mock_routes: FastifyPluginAsync = async (fastify)=>
{
    // Try to add the same email twice (email is unique).
    fastify.post('/test-duplicated-entry-error', async (req, rep) =>
    {
      await fastify.db.insert(usersTable).values({
        email             : "retry@vampify.io",
        password          : "123",
        verification_hash : "hash",
        is_verified       : true
      });

      await fastify.db.insert(usersTable).values({
        email             : "retry@vampify.io",
        password          : "123",
        verification_hash : "hash",
        is_verified       : true
      });
    });

    // Try to cause a validation error.
    fastify.get('/test-error-validation/:id',
    {
      schema: {
        params: Type.Object(
        {
          id: Type.Number()
        })
      }
    }, async () => {
      return { ok: true };
    });

    // Return a Random error.
    fastify.get('/test-error-generic', async () => {
      throw new Error('Boom!');
    });

    // Simulate the mysql2 driver error for deleting a parent row that is still referenced.
    // (Creating real FK tables here would need DDL, which implicitly commits the test transaction.)
    fastify.delete('/test-row-is-referenced', async () => {
      const err: any = new Error('Cannot delete or update a parent row: a foreign key constraint fails');
      err.code  = 'ER_ROW_IS_REFERENCED_2';
      err.errno = 1451;
      throw err;
    });

    // Real driver errors, wrapped by Drizzle in err.cause.
    fastify.post('/test-data-too-long', async () => {
      await fastify.db.insert(usersTable).values(newUser('x'.repeat(300) + '@vampify.io'));
    });

    fastify.post('/test-out-of-range', async () => {
      await fastify.db.execute(sql`INSERT INTO t_users (id, m_email, m_password, m_verification_hash, m_is_verified)
                                   VALUES (99999999999999999999, 'range@vampify.io', '123', 'hash', true)`);
    });

    // A Drizzle-style wrapper around an FK violation on insert (needs FK tables to trigger for real).
    fastify.post('/test-no-referenced-row', async () => {
      throw new Error('Failed query', { cause: Object.assign(new Error('Cannot add or update a child row'), { code: 'ER_NO_REFERENCED_ROW_2', errno: 1452 }) });
    });

    // Throws a driver error with the given code, wrapped in err.cause or bare.
    fastify.get('/test-db-error/:code', async (req) => {
      const { code } = req.params as { code: string };
      const { wrapped } = req.query as { wrapped?: string };
      const driverError = Object.assign(new Error(`driver error ${code}`), { code, errno: 1000 });
      throw wrapped ? new Error('Failed query', { cause: driverError }) : driverError;
    });

    // A database error with no mapping: a 500.
    fastify.get('/test-unknown-db-error', async () => {
      throw Object.assign(new Error('Something new went wrong'), { code: 'ER_SOMETHING_UNMAPPED', errno: 9999 });
    });

    // Error titles on routes without a response schema.
    fastify.get('/test-abort-404', async (req) => req.vampifyAbort(false, 404, 'not here'));
    fastify.get('/test-throw-503', async () => { throw fastify.httpErrors.serviceUnavailable('down for maintenance'); });
    fastify.get('/test-throw-418', async () => { throw fastify.httpErrors.imateapot(); });
};


describe('Vampify Framework Tests', () => 
{
  const e2e_suite = vampifySetupE2E(vampifyApp, mock_routes);

  test('should transform ER_DUP_ENTRY into 409 Conflict', async () =>
  {
    await e2e_suite.runInTransaction(async ()=>
    {
      const response = await e2e_suite.fastify.inject(
      {
        method: 'POST',
        url: '/test-duplicated-entry-error'
      });

      const payload = JSON.parse(response.payload);

      assert.strictEqual(response.statusCode, 409);
    });
  });

  test('should transform TypeBox validation errors into 400 Bad Request', async () =>
  {
    const response = await e2e_suite.fastify.inject({
      method: 'GET',
      url: '/test-error-validation/not-a-number'
    });

    const payload = JSON.parse(response.payload);

    assert.strictEqual(response.statusCode, 400);
    assert.ok(payload.message, 'Should contain a message');
    assert.ok(payload.details, 'Should contain validation details');
  });

  test('should return 500 for unknown generic errors', async () =>
  {
    // This shoud return a random error that causes an 500 internal server error.
    const response = await e2e_suite.fastify.inject({
      method: 'GET',
      url: '/test-error-generic'
    });

    const payload = JSON.parse(response.payload);

    assert.strictEqual(response.statusCode, 500);
  });

  test('should transform ER_ROW_IS_REFERENCED_2 into 409 Conflict', async () =>
  {
    const response = await e2e_suite.fastify.inject({
      method: 'DELETE',
      url: '/test-row-is-referenced'
    });

    const payload = JSON.parse(response.payload);

    assert.strictEqual(response.statusCode, 409);
    assert.strictEqual(payload.error, 'Conflict');
  });


  test('ER_DUP_ENTRY reply has the standard body shape', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify) =>
    {
      const response = await fastify.inject({ method: 'POST', url: '/test-duplicated-entry-error' });
      const payload  = response.json();

      assert.strictEqual(payload.statusCode, 409);
      assert.strictEqual(payload.error, 'Conflict');
      assert.strictEqual(payload.message, 'This record already exists.');
      assert.strictEqual(typeof payload.reqId, 'string');
      // In test mode details carry error.message (Drizzle's "Failed query: ..." wrapper message).
      assert.ok(typeof payload.details === 'string' && payload.details.length > 0, 'details are shown in test mode');
    });
  });

  test('a real ER_DATA_TOO_LONG becomes 400 Bad Request', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify) =>
    {
      const response = await fastify.inject({ method: 'POST', url: '/test-data-too-long' });
      const payload  = response.json();

      assert.strictEqual(response.statusCode, 400);
      assert.strictEqual(payload.error, 'Bad Request');
      assert.strictEqual(payload.message, 'Value is too long for the database field.');
    });
  });

  test('a real ER_WARN_DATA_OUT_OF_RANGE becomes 400 Bad Request', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify) =>
    {
      const response = await fastify.inject({ method: 'POST', url: '/test-out-of-range' });

      assert.strictEqual(response.statusCode, 400);
      assert.strictEqual(response.json().message, 'Numeric value is out of range.');
    });
  });

  test('ER_NO_REFERENCED_ROW_2 wrapped in err.cause becomes 400 Bad Request', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'POST', url: '/test-no-referenced-row' });

    assert.strictEqual(response.statusCode, 400);
    assert.strictEqual(response.json().message, 'Related record not found.');
  });

  test('an unmapped database error becomes 500 Internal Server Error', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'GET', url: '/test-unknown-db-error' });
    const payload  = response.json();

    assert.strictEqual(response.statusCode, 500);
    assert.strictEqual(payload.error, 'Internal Server Error');
    assert.strictEqual(payload.message, 'Something new went wrong', 'the message is shown in test mode');
    assert.ok(payload.stack, 'the stack is shown in test mode');
  });

  test('a 4xx error title is the standard one, not the error class name', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'GET', url: '/test-abort-404' });

    assert.strictEqual(response.statusCode, 404);
    assert.strictEqual(response.json().error, 'Not Found');
  });

  test('a thrown 5xx other than 500 keeps its own title', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'GET', url: '/test-throw-503' });
    const payload  = response.json();

    assert.strictEqual(response.statusCode, 503);
    assert.strictEqual(payload.statusCode, 503);
    assert.strictEqual(payload.error, 'Service Unavailable');
    assert.strictEqual(payload.message, 'down for maintenance');
  });

  test('error titles match the VampifyStandardResponseErrors literals', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'GET', url: '/test-throw-418' });

    assert.strictEqual(response.statusCode, 418);
    assert.strictEqual(response.json().error, "I'm a Teapot");
  });


  test('every mapped MySQL error code gets its status, title and message, bare or wrapped in err.cause', async () =>
  {
    const expected: Record<string, [number, string, string]> =
    {
      ER_DUP_ENTRY             : [409, 'Conflict',    'This record already exists.'],
      ER_NO_REFERENCED_ROW_2   : [400, 'Bad Request', 'Related record not found.'],
      ER_NO_REFERENCED_ROW     : [400, 'Bad Request', 'Related record not found.'],
      ER_DATA_TOO_LONG         : [400, 'Bad Request', 'Value is too long for the database field.'],
      ER_WARN_DATA_OUT_OF_RANGE: [400, 'Bad Request', 'Numeric value is out of range.'],
      ER_ROW_IS_REFERENCED_2   : [409, 'Conflict',    'This record is still referenced by other records.'],
      ER_ROW_IS_REFERENCED     : [409, 'Conflict',    'This record is still referenced by other records.']
    };

    for (const [code, [status, title, message]] of Object.entries(expected))
    {
      for (const wrapped of [false, true])
      {
        const response = await e2e_suite.fastify.inject({ method: 'GET', url: `/test-db-error/${code}${wrapped ? '?wrapped=1' : ''}` });
        const payload  = response.json();
        const label    = `${code}${wrapped ? ' (wrapped)' : ''}`;

        assert.strictEqual(response.statusCode, status, label);
        assert.strictEqual(payload.error, title, label);
        assert.strictEqual(payload.message, message, label);
      }
    }
  });

  test('a code that only looks like a lookup-table key (e.g. "constructor") is not mapped', async () =>
  {
    const response = await e2e_suite.fastify.inject({ method: 'GET', url: '/test-db-error/constructor' });

    assert.strictEqual(response.statusCode, 500);
  });
});
