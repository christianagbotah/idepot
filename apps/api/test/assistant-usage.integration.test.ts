/** Shared quota reservations must survive new controller instances and concurrency. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { UnitOfWork } from '../src/db/unit-of-work.js';
import { UsageController } from '../src/intelligence/assistant.service.js';
import { createApiFixture, type ApiFixture } from './helpers.js';

describe('assistant durable quota', () => {
  let fx: ApiFixture;
  let uow: UnitOfWork;
  beforeAll(async () => {
    fx = await createApiFixture();
    uow = fx.app.get(UnitOfWork, { strict: false });
  }, 240_000);
  afterAll(async () => { await fx?.close(); });

  it('serializes concurrent requests across independent controller instances and retains the limit', async () => {
    const tenant = fx.tenantA;
    const user = tenant.users.owner!.id;
    const a = new UsageController(uow);
    const b = new UsageController(uow);
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) =>
      (i % 2 === 0 ? a : b).check(tenant.tenantId, user)));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
    expect(results.filter((r) => !r.allowed)).toHaveLength(4);
    expect(await new UsageController(uow).check(tenant.tenantId, user)).toMatchObject({ allowed: false });
    const count = await fx.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ai_assistant_usage WHERE tenant_id=$1 AND user_id=$2', [tenant.tenantId, user]);
    expect(count.rows[0]!.n).toBe(20);
    const other = fx.tenantB;
    expect(await b.check(other.tenantId, other.users.owner!.id)).toEqual({ allowed: true });
  });

  it('enforces the tenant-wide daily budget even for a different user', async () => {
    const tenant = fx.tenantA;
    const user = tenant.users.owner!.id;
    const otherUser = tenant.users.manager!.id;
    // Fill the tenant budget using the owner; the manager has no reservations.
    await fx.admin.query(
      `INSERT INTO ai_assistant_usage (tenant_id,user_id,reserved_at)
       SELECT $1,$2,date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       FROM generate_series(1,200)`, [tenant.tenantId, user]);
    const result = await new UsageController(uow).check(tenant.tenantId, otherUser);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('daily budget');
  });
});
