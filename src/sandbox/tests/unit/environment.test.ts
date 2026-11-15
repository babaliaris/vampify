import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import Fastify from 'fastify';
import vampifyEnvPlugin, { vampifyIsDevMode, vampifyIsProdMode, vampifyIsTestMode } from '@vampify/env';


/**
 * The env plugin validates process.env against VampifyEnvSchema (with type coercion).
 * Every test sets process.env to a known set of variables, and restores it afterwards.
 */

const VALID_ENV: Record<string, string> =
{
  DB_URL      : 'mysql://user:pass@localhost:3306/db',
  DB_HOST     : 'localhost',
  DB_USER     : 'user',
  DB_PASS     : 'pass',
  DB_NAME     : 'db',
  DB_LIMIT    : '10',
  DB_DEBUG    : 'false',
  JWT_SECRET  : 'secret',
  JWT_EXPIRES : '3600',
  RUN_MODE    : 'test',
  LOGGING     : 'true',
  LOG_METHOD  : 'stdout',
  SERVER_PORT : '3000'
};

const originalEnv = { ...process.env };

function setEnv(env: Record<string, string>)
{
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
}

/** Boot a bare Fastify instance with only the env plugin. */
async function boot(env: Record<string, string>)
{
  setEnv(env);
  const fastify = Fastify({ logger: false });
  await fastify.register(vampifyEnvPlugin);
  await fastify.ready();
  return fastify;
}

/** Boot with VALID_ENV, minus `remove`, plus `overrides`. */
const bootWith = (overrides: Record<string, string> = {}, remove: string[] = []) =>
{
  const env = { ...VALID_ENV, ...overrides };
  for (const key of remove) delete env[key];
  return boot(env);
};


describe('Environment Plugin', () =>
{
  afterEach(() => setEnv(originalEnv as Record<string, string>));


  test('a valid env is coerced to the schema types', async () =>
  {
    const fastify = await bootWith();
    const envs    = fastify.getEnvs();

    assert.strictEqual(envs.DB_LIMIT, 10);
    assert.strictEqual(envs.JWT_EXPIRES, 3600);
    assert.strictEqual(envs.SERVER_PORT, 3000);
    assert.strictEqual(envs.DB_DEBUG, false);
    assert.strictEqual(envs.LOGGING, true);
    assert.strictEqual(envs.DB_HOST, 'localhost');

    await fastify.close();
  });


  test('optional variables may be missing', async () =>
  {
    const fastify = await bootWith();

    assert.strictEqual(fastify.getEnvs().LOG_SHIPPER_KEY, undefined);
    assert.strictEqual(fastify.getEnvs().MAILER_PORT, undefined);

    await fastify.close();
  });


  test('optional variables are coerced when set', async () =>
  {
    const fastify = await bootWith({ MAILER_PORT: '587', LOG_SHIPPER_KEY: 'key' });

    assert.strictEqual(fastify.getEnvs().MAILER_PORT, 587);
    assert.strictEqual(fastify.getEnvs().LOG_SHIPPER_KEY, 'key');

    await fastify.close();
  });


  test('every required variable is enforced', async () =>
  {
    for (const key of Object.keys(VALID_ENV))
    {
      await assert.rejects(bootWith({}, [key]), new RegExp(key), `booting without ${key} should fail`);
    }
  });


  test('ill-typed values fail the boot', async () =>
  {
    const invalid: Record<string, string> =
    {
      DB_LIMIT    : 'ten',
      JWT_EXPIRES : '1.5',   // an integer
      SERVER_PORT : 'port',
      DB_DEBUG    : 'yes',   // only "true"/"false"
      LOGGING     : 'maybe',
      MAILER_PORT : '58.7'
    };

    for (const [key, value] of Object.entries(invalid))
    {
      await assert.rejects(bootWith({ [key]: value }), new RegExp(key), `${key}=${value} should fail the boot`);
    }
  });


  test('the mode checks read NODE_ENV on every call', () =>
  {
    const cases: [string | undefined, boolean, boolean, boolean][] =
    [
      // NODE_ENV       dev    prod   test
      ['development',  true,  false, false],
      ['production',   false, true,  false],
      ['test',         false, false, true ],
      ['staging',      false, false, false],
      [undefined,      false, false, false]
    ];

    for (const [nodeEnv, dev, prod, testMode] of cases)
    {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else                       process.env.NODE_ENV = nodeEnv;

      assert.strictEqual(vampifyIsDevMode(),  dev,      `vampifyIsDevMode() with NODE_ENV=${nodeEnv}`);
      assert.strictEqual(vampifyIsProdMode(), prod,     `vampifyIsProdMode() with NODE_ENV=${nodeEnv}`);
      assert.strictEqual(vampifyIsTestMode(), testMode, `vampifyIsTestMode() with NODE_ENV=${nodeEnv}`);
    }
  });


  test('the mode checks are decorated on the instance', async () =>
  {
    const fastify = await bootWith();
    process.env.NODE_ENV = 'production';

    assert.strictEqual(fastify.vampifyIsProdMode(), true);
    assert.strictEqual(fastify.vampifyIsDevMode(), false);
    assert.strictEqual(fastify.vampifyIsTestMode(), false);

    await fastify.close();
  });
});
