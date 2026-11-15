import { test, describe} from 'node:test';
import assert from 'node:assert';
import { vampifySetupE2E } from "@vampify/test";
import {vampifyApp} from "../../app.js";
import { ROUTE_ENDPOINTS } from '../../literals.js';

describe('Vampify Framework Tests', () => 
{
  const e2e_suite = vampifySetupE2E(vampifyApp);

  test(`GET ${ROUTE_ENDPOINTS.HEALTH.ROOT}`, async () =>
  {

    const response = await e2e_suite.fastify.inject({
      method: 'GET',
      url   : ROUTE_ENDPOINTS.HEALTH.ROOT
    });

    assert.strictEqual(response.statusCode, 200);
  });



  test(`GET ${ROUTE_ENDPOINTS.HEALTH.ROOT} reports 503 when the database is unreachable`, async () =>
  {
    const fastify = e2e_suite.fastify;
    const stockDB = fastify.db;

    // The health route reads fastify.db at request time, so a failing stand-in takes effect.
    fastify.db = { execute: async () => { throw new Error('connect ECONNREFUSED'); } } as any;

    try
    {
      const response = await fastify.inject({ method: 'GET', url: ROUTE_ENDPOINTS.HEALTH.ROOT });

      assert.strictEqual(response.statusCode, 503);
      assert.strictEqual(response.json().status, 'unhealthy');
      assert.strictEqual(response.json().db, 'unreachable');
    }

    finally
    {
      fastify.db = stockDB;
    }
  });



  test('Environment Variables', async () =>
  {
    const envs = e2e_suite.fastify.getEnvs();

    assert.strictEqual(e2e_suite.fastify.vampifyIsTestMode(), true);
    assert.strictEqual(e2e_suite.fastify.vampifyIsDevMode(), false);
    assert.strictEqual(e2e_suite.fastify.vampifyIsProdMode(), false);

    // The values come from .env.test, coerced to the schema types.
    for (const key of ['DB_URL', 'DB_HOST', 'DB_USER', 'DB_PASS', 'DB_NAME', 'JWT_SECRET'] as const)
    {
      assert.strictEqual(envs[key], process.env[key], `${key} should match .env.test`);
    }

    assert.strictEqual(envs.DB_LIMIT, Number(process.env.DB_LIMIT));
    assert.strictEqual(envs.JWT_EXPIRES, Number(process.env.JWT_EXPIRES));
    assert.strictEqual(envs.SERVER_PORT, Number(process.env.SERVER_PORT));
    assert.strictEqual(envs.DB_DEBUG, false);
    assert.strictEqual(envs.LOGGING, false);

    // The e2e tests run against a dedicated test database.
    assert.match(envs.DB_NAME, /test/, 'DB_NAME should be a test database');
  });

});
