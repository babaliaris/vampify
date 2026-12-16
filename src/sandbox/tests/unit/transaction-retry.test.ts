import { test, describe } from 'node:test';
import assert from 'node:assert';
import { runInTransactionRetry } from '@/core/plugins/database.js';


/**
 * runInTransactionRetry() is unit tested with a fake db, because in e2e tests
 * fastify.db is always the test transaction, which takes the no-retry bypass.
 */

const deadlock      = () => Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' });
const wrappedDeadlock = () => Object.assign(new Error('Failed query'), { cause: { code: 'ER_LOCK_DEADLOCK' } });

const changed       = () => Object.assign(new Error('Record has changed since last read'), { code: 'ER_CHECKREAD' });
const wrappedChanged  = () => Object.assign(new Error('Failed query'), { cause: { code: 'ER_CHECKREAD' } });

/**
 * A fake db whose transaction() runs the callback with a fake tx,
 * failing the first attempts with the given errors.
 */
function fakeDb(failures: Error[] = [])
{
  const state = { transactions: 0 };
  const tx    = { __fake_tx__: true };

  const db: any =
  {
    async transaction(cb: (tx: any) => Promise<unknown>)
    {
      const attempt = state.transactions++;
      if (attempt < failures.length) throw failures[attempt];
      return await cb(tx);
    }
  };

  return { db, tx, state };
}

function fakeReq()
{
  const warnings: any[] = [];
  const req: any = { log: { warn: (obj: any, msg: string) => warnings.push({ obj, msg }) } };
  return { req, warnings };
}


describe('runInTransactionRetry()', () =>
{
  test('runs the callback in a transaction and returns its result', async () =>
  {
    const { db, tx, state } = fakeDb();
    const { req, warnings } = fakeReq();

    const result = await runInTransactionRetry(req, db, async (received) =>
    {
      assert.strictEqual(received, tx);
      return 42;
    });

    assert.strictEqual(result, 42);
    assert.strictEqual(state.transactions, 1);
    assert.strictEqual(warnings.length, 0);
  });


  test('retries after a deadlock and returns the result of the successful attempt', async () =>
  {
    const { db, state }     = fakeDb([deadlock(), deadlock()]);
    const { req, warnings } = fakeReq();

    const result = await runInTransactionRetry(req, db, async () => 'ok');

    assert.strictEqual(result, 'ok');
    assert.strictEqual(state.transactions, 3);
    assert.strictEqual(warnings.length, 2, 'one warning per retried deadlock');
    assert.match(warnings[0].msg, /DEADLOCK/);
    assert.deepStrictEqual(warnings.map((w) => w.obj.current_try), [0, 1]);
  });


  test('detects a deadlock wrapped in err.cause (as Drizzle wraps driver errors)', async () =>
  {
    const { db, state } = fakeDb([wrappedDeadlock()]);
    const { req }       = fakeReq();

    assert.strictEqual(await runInTransactionRetry(req, db, async () => 'ok'), 'ok');
    assert.strictEqual(state.transactions, 2);
  });


  test('retries when a row changed since the snapshot (ER_CHECKREAD), also wrapped', async () =>
  {
    const { db, state }     = fakeDb([changed(), wrappedChanged()]);
    const { req, warnings } = fakeReq();

    assert.strictEqual(await runInTransactionRetry(req, db, async () => 'ok'), 'ok');
    assert.strictEqual(state.transactions, 3);
    assert.strictEqual(warnings.length, 2);
    assert.match(warnings[0].msg, /ER_CHECKREAD/);
  });


  test('rethrows ER_CHECKREAD once maxRetries attempts are used up', async () =>
  {
    const last          = changed();
    const { db, state } = fakeDb([changed(), last]);
    const { req }       = fakeReq();

    await assert.rejects(runInTransactionRetry(req, db, async () => 'ok', 2), (err) => err === last);
    assert.strictEqual(state.transactions, 2);
  });


  test('does not retry a non-deadlock error', async () =>
  {
    const dup               = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
    const { db, state }     = fakeDb([dup]);
    const { req, warnings } = fakeReq();

    await assert.rejects(runInTransactionRetry(req, db, async () => 'ok'), (err) => err === dup);
    assert.strictEqual(state.transactions, 1);
    assert.strictEqual(warnings.length, 0);
  });


  test('does not retry an error thrown by the callback itself', async () =>
  {
    const { db, state } = fakeDb();
    const { req }       = fakeReq();

    await assert.rejects(
      runInTransactionRetry(req, db, async () => { throw new Error('callback failed'); }),
      /callback failed/
    );
    assert.strictEqual(state.transactions, 1);
  });


  test('rethrows the deadlock once maxRetries attempts are used up', async () =>
  {
    const last              = deadlock();
    const { db, state }     = fakeDb([deadlock(), deadlock(), last]);
    const { req, warnings } = fakeReq();

    await assert.rejects(runInTransactionRetry(req, db, async () => 'ok', 3), (err) => err === last);
    assert.strictEqual(state.transactions, 3);
    assert.strictEqual(warnings.length, 2, 'the last attempt is not reported as a retry');
  });


  test('maxRetries = 0 never runs the callback', async () =>
  {
    const { db, state } = fakeDb();
    const { req }       = fakeReq();
    let called          = false;

    await assert.rejects(
      runInTransactionRetry(req, db, async () => { called = true; }, 0),
      /maximum deadlock retries/
    );
    assert.strictEqual(called, false);
    assert.strictEqual(state.transactions, 0);
  });


  test('inside a vampify test transaction, runs the callback directly on it without retrying', async () =>
  {
    const testTx: any       = { __is_vampify_test_transaction__: true, transaction: () => assert.fail('must not open a nested transaction') };
    const { req, warnings } = fakeReq();
    let calls               = 0;

    await assert.rejects(
      runInTransactionRetry(req, testTx, async (received) =>
      {
        calls++;
        assert.strictEqual(received, testTx);
        throw deadlock();
      }),
      /Deadlock/
    );

    assert.strictEqual(calls, 1, 'deadlocks surface in tests instead of being retried');
    assert.strictEqual(warnings.length, 0);
  });
});
