import { Controller, Get } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import type { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { PG_POOL } from './db/unit-of-work.js';
import { Public } from './auth/public.decorator.js';

/**
 * Deployed release identity (staging-runbook V1):
 *  - IDEPOT_DEPLOY_SHA from the environment when the operator sets it, else
 *  - the DEPLOY_SHA file shipped beside dist/main.js in every release
 *    (a per-release fact written by package-release.sh — it can never go
 *    stale the way an environment file copied between releases can; owner
 *    review 5901466828 P0-4),
 *  - 'dev' when neither is present (never a guess).
 */
function resolveDeploySha(): string {
  const fromEnv = process.env.IDEPOT_DEPLOY_SHA ?? '';
  if (/^[0-9a-f]{7,40}$/.test(fromEnv)) return fromEnv;
  try {
    const fromFile = readFileSync('DEPLOY_SHA', 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/.test(fromFile)) return fromFile;
  } catch {
    // no DEPLOY_SHA file (dev checkout) — fall through to 'dev'
  }
  return 'dev';
}
const DEPLOY_SHA = resolveDeploySha();

@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Public()
  @Get()
  async health(): Promise<{ status: string; database: string; sha: string; uptimeSeconds: number }> {
    const uptimeSeconds = Math.floor(process.uptime());
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok', database: 'up', sha: DEPLOY_SHA, uptimeSeconds };
    } catch {
      return { status: 'ok', database: 'down', sha: DEPLOY_SHA, uptimeSeconds };
    }
  }
}
