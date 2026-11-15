import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FastifyPluginAsync } from 'fastify';
import { Type } from '@sinclair/typebox';
import { vampifySetupE2E } from "@vampify/test";
import { VAMPIFY_LITERALS, VampifyInstance } from '@vampify/literals';
import { vampifyApp } from "@/sandbox/app.js";


const DEVICE_ID = 'roles-test-device';

const ROUTE_LOGIN       = '/test-roles/login';
const ROUTE_ADMIN       = '/test-roles/admin';
const ROUTE_STAFF       = '/test-roles/staff';
const ROUTE_NO_AUTH     = '/test-roles/no-auth';


const mock_routes: FastifyPluginAsync = async (instance) =>
{
  const fastify = instance as VampifyInstance;

  // Signs user "1" with an optional role (native flow, so the token comes back in the body).
  fastify.get(ROUTE_LOGIN,
  {
    schema: { querystring: Type.Object({ role: Type.Optional(Type.String()) }) }
  }, async (req, rep) =>
  {
    return await rep.vampifySignPayload('1', null, { device_id: DEVICE_ID, user_role: req.query.role });
  });

  // A single role.
  fastify.get(ROUTE_ADMIN,
  {
    preHandler: [fastify.vampifyAuth, fastify.vampifyRequireRolesAuth<string>('ADMIN')]
  }, async (req) => ({ role: req.vampify_payload?.user_role }));

  // An array of roles.
  fastify.get(ROUTE_STAFF,
  {
    preHandler: [fastify.vampifyAuth, fastify.vampifyRequireRolesAuth<string>(['ADMIN', 'EDITOR'])]
  }, async (req) => ({ role: req.vampify_payload?.user_role }));

  // Misuse: the role guard without vampifyAuth before it.
  fastify.get(ROUTE_NO_AUTH,
  {
    preHandler: [fastify.vampifyRequireRolesAuth<string>('ADMIN')]
  }, async () => ({ ok: true }));
};


describe('Role Guard Tests', () =>
{
  const e2e_suite = vampifySetupE2E(vampifyApp, mock_routes);

  // Login with the given role and return the auth headers for the protected routes.
  const loginAs = async (role?: string): Promise<Record<string, string>> =>
  {
    const res = await e2e_suite.fastify.inject(
    {
      method: 'GET',
      url   : ROUTE_LOGIN,
      query : role ? { role } : {}
    });

    assert.strictEqual(res.statusCode, 200);
    return { authorization: `Bearer ${res.json().token}`, [VAMPIFY_LITERALS.X_NATIVE_DEVICE_ID]: DEVICE_ID };
  };

  const get = (url: string, headers: Record<string, string> = {}) =>
    e2e_suite.fastify.inject({ method: 'GET', url, headers });


  test('the required role is let through, and user_role reaches req.vampify_payload', async () =>
  {
    const res = await get(ROUTE_ADMIN, await loginAs('ADMIN'));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), { role: 'ADMIN' });
  });


  test('a different role is rejected with 403 Forbidden', async () =>
  {
    const res = await get(ROUTE_ADMIN, await loginAs('GUEST'));

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.json().error, 'Forbidden');
    assert.deepStrictEqual(res.json().details, { roles: ['ADMIN'], actual: 'GUEST' });
  });


  test('any role of a roles array is let through', async () =>
  {
    for (const role of ['ADMIN', 'EDITOR'])
    {
      const res = await get(ROUTE_STAFF, await loginAs(role));
      assert.strictEqual(res.statusCode, 200, `role ${role} should be allowed`);
      assert.deepStrictEqual(res.json(), { role });
    }

    assert.strictEqual((await get(ROUTE_STAFF, await loginAs('GUEST'))).statusCode, 403);
  });


  test('roles are case-sensitive', async () =>
  {
    assert.strictEqual((await get(ROUTE_ADMIN, await loginAs('admin'))).statusCode, 403);
  });


  test('a token signed without a user_role is a 500 (the role must be set at vampifySignPayload())', async () =>
  {
    const res = await get(ROUTE_ADMIN, await loginAs());

    assert.strictEqual(res.statusCode, 500);
  });


  test('without a token, vampifyAuth rejects with 401 before the role guard runs', async () =>
  {
    const res = await get(ROUTE_ADMIN);

    assert.strictEqual(res.statusCode, 401);
  });


  test('the role guard without vampifyAuth before it is a 500', async () =>
  {
    const res = await get(ROUTE_NO_AUTH, await loginAs('ADMIN'));

    assert.strictEqual(res.statusCode, 500);
  });
});
