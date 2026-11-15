import { test, describe} from 'node:test';
import assert from 'node:assert';
import { VampifyInstance } from "@/core/vampify-literals.js";
import { vampifySetupE2E } from "@vampify/test";
import {vampifyApp} from "@/sandbox/app.js";
import { FastifyPluginAsync } from 'fastify';

import { eq, sql, Table } from 'drizzle-orm';
import * as schema from "../../db/schema.js";
import {usersTable} from "../../db/schema.js";

const mock_routes: FastifyPluginAsync = async (fastify)=>
{
  fastify.post('/test-transaction-retry', async (req, rep) =>
  {
    const result = await req.runInTransactionRetry(async (tx) =>
    {
      const insertResult = await tx.insert(usersTable).values(
      {
        email             : "retry@vampify.io",
        password          : "123",
        verification_hash : "hash",
        is_verified       : true
      });

      // Fetch back the newly inserted row inside the transaction block
      const row = await tx
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, insertResult[0].insertId));

      return row[0];
    });

    return rep.status(201).send(result);
  });
};


describe('Database Tests', () =>
{
  const e2e_suite = vampifySetupE2E(vampifyApp, mock_routes);

  test('table should exist', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify)=>
    {
      const tables = Object.values(schema).filter((entry) => entry instanceof Table);

      for (let table of tables)
      {
        const select_result = await fastify.db.select().from(table).limit(1);
        assert(select_result.length === 0);
      }
    });
  });



  test('Test Transaction Insert', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify: VampifyInstance)=>
    {
      // Insert a user and check for success.
      const insert_result = await fastify.db
      .insert(usersTable)
      .values(
      {
        email             : "email@vampify.io",
        password          : "123",
        verification_hash : "hash",
        is_verified       : true
      });
      assert(insert_result[0].insertId > 0);

      // Do a select test.
      let select_result = await fastify.db
      .select()
      .from(usersTable)
      .where(
        eq(usersTable.email, "email@vampify.io")
      );
      assert(select_result.length === 1);
    });
  });

  test('Test Transaction Cleared', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify: VampifyInstance)=>
    {
      // Previous 'Test Transaction' should have rolled back, so the entry should no exist.
      let select_result = await fastify.db
      .select()
      .from(usersTable)
      .where(
        eq(usersTable.email, "email@vampify.io")
      );
      assert(select_result.length === 0);
    });
  });


  test('Should execute runInTransactionRetry successfully via request payload', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify: VampifyInstance)=>
    {
      const response = await fastify.inject(
      {
        method: 'POST',
        url   : '/test-transaction-retry'
      });

      assert.strictEqual(response.statusCode, 201);

      const body = JSON.parse(response.payload);
      assert.strictEqual(body.email, "retry@vampify.io");
      assert.strictEqual(body.password, "123");
      assert.strictEqual(body.verification_hash, "hash");
      assert.strictEqual(body.is_verified, true);
    });
  });


  test('DATETIME values come back as strings (dateStrings), not Date objects', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify) =>
    {
      const [rows]: any = await fastify.db.execute(sql`SELECT CAST('2026-01-02 03:04:05' AS DATETIME) AS at, CURDATE() AS today`);

      assert.strictEqual(rows[0].at, '2026-01-02 03:04:05');
      assert.match(rows[0].today, /^\d{4}-\d{2}-\d{2}$/);
    });
  });


  // ==========================================
  // vampifySetupE2E().runInTransaction() itself
  // ==========================================

  const fkChecks = async (db: VampifyInstance['db']): Promise<number> =>
  {
    const [rows]: any = await db.execute(sql`SELECT @@SESSION.foreign_key_checks AS fk`);
    return Number(rows[0].fk);
  };


  test('runInTransaction(fk_check=false) disables foreign key checks inside the test', async () =>
  {
    await e2e_suite.runInTransaction(async (fastify) =>
    {
      assert.strictEqual(await fkChecks(fastify.db), 0);
    }, false);
  });


  test('runInTransaction() rethrows a failing test body and restores the stock fastify.db', async () =>
  {
    const stock = e2e_suite.fastify.db;

    await assert.rejects(
      e2e_suite.runInTransaction(async () => { throw new Error('test body failed'); }),
      /test body failed/
    );

    assert.strictEqual(e2e_suite.fastify.db, stock);
  });


  test('A failing runInTransaction(fk_check=false) does not leave foreign key checks off on the pooled connection', async () =>
  {
    await assert.rejects(
      e2e_suite.runInTransaction(async () => { throw new Error('test body failed'); }, false),
      /test body failed/
    );

    // SET FOREIGN_KEY_CHECKS is a session variable: a rollback does not undo it,
    // and the connection goes back to the pool (and is handed out again right away).
    assert.strictEqual(await fkChecks(e2e_suite.fastify.db), 1);
  });

});
