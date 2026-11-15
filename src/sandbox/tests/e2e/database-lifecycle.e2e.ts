import { test, describe, before, afterEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import dotenv from 'dotenv';
import Fastify from 'fastify';
import { sql } from 'drizzle-orm';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { vampifyApp } from '@/sandbox/app.js';


/**
 * Database plugin startup & shutdown.
 *
 * vampifySetupE2E() boots one healthy instance per file, so this suite boots its own
 * instances: one per test, with the env changed where needed.
 */
describe('Database Lifecycle Tests', () =>
{
  let savedEnv: NodeJS.ProcessEnv;

  before(() =>
  {
    dotenv.config({ path: path.join(process.cwd(), '.env.test'), quiet: true });
    savedEnv = { ...process.env };
  });

  afterEach(() =>
  {
    Object.assign(process.env, savedEnv);
  });

  const create = async () =>
  {
    const fastify = Fastify({ logger: false }).withTypeProvider<TypeBoxTypeProvider>();
    await fastify.register(vampifyApp);
    return fastify;
  };


  test('the server fails to start when the database is unreachable', async () =>
  {
    process.env.DB_NAME = 'vampify_database_that_does_not_exist';

    const fastify = await create();

    try
    {
      // onReady runs SELECT 1, so ready() rejects instead of starting a server without a database.
      await assert.rejects(async () => { await fastify.ready(); }, (err: any) =>
      {
        const code = err.code ?? err.cause?.code;
        assert.strictEqual(code, 'ER_BAD_DB_ERROR', `unexpected error: ${err.message}`);
        return true;
      });
    }

    finally
    {
      // The pool is still ended on close, so the test process can exit.
      await fastify.close();
    }
  });


  test('a healthy database starts the server, and close() ends the pool', async () =>
  {
    const fastify = await create();
    await fastify.ready();

    const db = fastify.db;
    await db.execute(sql`SELECT 1`);

    await fastify.close();

    // Drizzle wraps the driver error in err.cause.
    await assert.rejects(db.execute(sql`SELECT 1`), (err: any) =>
    {
      assert.match(err.cause?.message ?? err.message, /Pool is closed/);
      return true;
    });
  });
});
