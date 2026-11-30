import { Global, Module } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL, UnitOfWork } from './unit-of-work.js';

function url(env: string, what: string): string {
  const v = process.env[env];
  if (!v) throw new Error(`${env} must be set (${what})`);
  return v;
}

/**
 * Runtime HTTP processes hold ONLY the RLS-subject application's DB role.
 * Schema migrations/tenant bootstrap use a separate short-lived privileged
 * CLI connection, not an injectable NestJS pool. Tenant slug discovery uses
 * narrowly scoped SECURITY DEFINER functions from migration 0022.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () =>
        new Pool({
          connectionString: url('IDEPOT_DATABASE_URL', 'application role, RLS-subject'),
          max: 10,
        }),
    },
    UnitOfWork,
  ],
  exports: [PG_POOL, UnitOfWork],
})
export class DbModule {}
