/**
 * Phase 7a intelligence endpoints — the rules catalog, the scan command,
 * the alert queue (list/detail/lifecycle/feedback) and the run ledger.
 *
 * RBAC: intelligence:read (owner/admin/manager/auditor/accountant/
 * procurement) for every read + the feedback loop; intelligence:manage
 * (owner/admin/manager) for scans and alert lifecycle transitions.
 * Cashiers deliberately see NOTHING — an anomaly/fraud queue visible to
 * the monitored population defeats its purpose; stockout and dead-stock
 * alerts flow to the same managers/procurement who act on them.
 *
 * Every mutation is audited (who scanned, who acknowledged/resolved/
 * dismissed, who gave feedback). Alerts never mutate financial state.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RequirePermissions } from '../rbac/permissions.decorator.js';
import { RbacGuard } from '../rbac/rbac.guard.js';
import { parseBody } from '../parse-body.js';
import { INTELLIGENCE_RULE_CATALOG } from '@idepot/domain';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork } from '../db/unit-of-work.js';
import { INTELLIGENCE_RULE_IDS, type IntelligenceRuleId } from './intelligence.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { IntelligenceService } from './intelligence.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { DemandForecastService } from './forecast.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { ProcurementIntelligenceService } from './procurement.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { FinancialIntelligenceService } from './financial.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { AssistantService } from './assistant.service.js';

import { visibleAlertRules } from './alert-access.js';

type Principal = { userId: string; tenantId: string; displayName: string; roles: string[] };

function principalOf(req: Request): Principal {
  // req.principal (set by JwtAuthGuard) already carries userId/tenantId/
  // displayName/roles — pass it through for intent-level permission checks
  return req.principal as Principal;
}

const ScanSchema = z.object({
  /** how far back the EVENT-window (anomaly) rules look */
  windowDays: z.number().int().min(1).max(365).default(30),
  /** empty = all rules */
  rules: z.array(z.enum(INTELLIGENCE_RULE_IDS)).max(16).default([]),
});

const LifecycleSchema = z.object({
  note: z.string().trim().min(1).max(500).nullish(),
});

const FeedbackSchema = z.object({
  useful: z.boolean(),
  reason: z.string().trim().min(1).max(500).nullish(),
});

const ListQuerySchema = z.object({
  status: z.enum(['open', 'acknowledged', 'resolved', 'dismissed']).optional(),
  ruleId: z.string().max(60).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  entityType: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Directive 010 P2 — conversion of an approved recommendation into a
 *  DRAFT purchase order. Quantities and prices come from the advisory
 *  recommendation payload (prefilled by the UI); the draft still goes
 *  through the normal PO approval lifecycle before anything is ordered. */
const ConvertToDraftPoSchema = z.object({
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().max(2000).optional(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        /** positive decimal(18,6) string, e.g. "48.000000" */
        orderedQuantity: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/),
        /** decimal(18,4) money string, e.g. "125.5000" */
        unitPrice: z.string().regex(/^\d{1,14}(\.\d{1,4})?$/),
        expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        fromRecommendation: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(200),
});

const AssistantQuerySchema = z.object({
  question: z.string().min(1).max(500),
});

const ExtractInvoiceSchema = z.object({
  text: z.string().max(20000).optional(),
  imageBase64: z.string().max(8_000_000).optional(),
});

@UseGuards(JwtAuthGuard, RbacGuard)
@Controller('intelligence')
export class IntelligenceController {
  constructor(
    private readonly service: IntelligenceService,
    private readonly forecasts: DemandForecastService,
    private readonly procurement: ProcurementIntelligenceService,
    private readonly financial: FinancialIntelligenceService,
    private readonly assistant: AssistantService,
    private readonly uow: UnitOfWork,
  ) {}

  /** Self-describing rule catalog (ids, semantics, default thresholds). */
  @Get('rules')
  @RequirePermissions('intelligence:read')
  rules(@Req() req: Request) {
    const allowed = visibleAlertRules(principalOf(req).roles);
    return INTELLIGENCE_RULE_CATALOG.filter((rule) => allowed === null || allowed.includes(rule.ruleId));
  }

  /**
   * Phase 7b probabilistic demand forecast (Directive 009 Priority 4).
   * ADVISORY ONLY: per-product probabilistic forecasts (point + empirical
   * prediction intervals), time-aware backtests, baseline benchmarks and
   * safety-stock / reorder-point / EOQ recommendations from REAL demand
   * history, supplier lead times, open POs and stock in transit. NEVER
   * creates a purchase order or mutates financial state.
   */
  @Get('demand-forecast')
  @RequirePermissions('intelligence:read')
  demandForecast(
    @Req() req: Request,
    @Query('warehouseId') warehouseId?: string,
    @Query('windowDays') windowDays?: string,
    @Query('horizonDays') horizonDays?: string,
    @Query('maxProducts') maxProducts?: string,
    @Query('serviceLevel') serviceLevel?: string,
    @Query('search') search?: string,
    @Query('minTotalDemand') minTotalDemand?: string,
  ) {
    const p = principalOf(req);
    return this.forecasts.forecast(p, {
      warehouseId: warehouseId && warehouseId !== '' ? warehouseId : undefined,
      windowDays: windowDays ? Number(windowDays) : undefined,
      horizonDays: horizonDays ? Number(horizonDays) : undefined,
      maxProducts: maxProducts ? Number(maxProducts) : undefined,
      serviceLevel: serviceLevel ? Number(serviceLevel) : undefined,
      search: search && search.trim() !== '' ? search.trim() : undefined,
      minTotalDemand: minTotalDemand ? Number(minTotalDemand) : undefined,
    });
  }

  /* ------------------- Phase 7c procurement intelligence ------------------- */

  /**
   * Supplier performance scorecards from REAL posted goods receipts:
   * delivery reliability, lead-time distribution, fill/rejection rates
   * and a peer-relative price score. Advisory only.
   */
  @Get('procurement/suppliers')
  @RequirePermissions('intelligence:read')
  procurementSuppliers(
    @Req() req: Request,
    @Query('windowDays') windowDays?: string,
  ) {
    const p = principalOf(req);
    return this.procurement.supplierScores(p, {
      windowDays: windowDays ? Number(windowDays) : undefined,
    });
  }

  /** Observed purchase unit-cost trends per product (optionally filtered). */
  @Get('procurement/price-trends')
  @RequirePermissions('intelligence:read')
  procurementPriceTrends(
    @Req() req: Request,
    @Query('windowDays') windowDays?: string,
    @Query('productId') productId?: string,
  ) {
    const p = principalOf(req);
    return this.procurement.priceTrends(p, {
      windowDays: windowDays ? Number(windowDays) : undefined,
      productId: productId && productId !== '' ? productId : undefined,
    });
  }

  /**
   * Intelligent purchasing recommendations: demand-forecast reorder
   * quantities joined with supplier scorecards, urgency from stockout
   * probability. ADVISORY — converting them is a separate, authorized,
   * audited action.
   */
  @Get('procurement/recommendations')
  @RequirePermissions('intelligence:read')
  procurementRecommendations(
    @Req() req: Request,
    @Query('windowDays') windowDays?: string,
    @Query('horizonDays') horizonDays?: string,
    @Query('maxProducts') maxProducts?: string,
    @Query('serviceLevel') serviceLevel?: string,
  ) {
    const p = principalOf(req);
    return this.procurement.recommendations(p, {
      windowDays: windowDays ? Number(windowDays) : undefined,
      horizonDays: horizonDays ? Number(horizonDays) : undefined,
      maxProducts: maxProducts ? Number(maxProducts) : undefined,
      serviceLevel: serviceLevel ? Number(serviceLevel) : undefined,
    });
  }

  /**
   * Convert approved recommendations into a DRAFT purchase order through
   * the existing controlled purchasing workflow. Requires purchasing:write
   * (procurement/owner/admin roles), never submits or approves, and leaves
   * an intelligence.procurement_convert audit record with provenance.
   */
  @Post('procurement/convert-to-draft-po')
  @RequirePermissions('intelligence:read', 'purchasing:write')
  async convertToDraftPo(@Req() req: Request, @Body() body: unknown) {
    const p = principalOf(req);
    const dto = parseBody(ConvertToDraftPoSchema, body);
    return this.procurement.convertToDraftPo(p, dto);
  }

  /* ---------------------- Phase 7d financial intelligence ------------------ */

  /**
   * Financial overview: credit risk + late-payment probability per
   * customer, AR aging, weekly cash-flow projection, working-capital
   * metrics, daily-sales anomalies and customer segmentation. READ-ONLY.
   */
  @Get('financial/overview')
  @RequirePermissions('intelligence:read', 'financial-report:read')
  financialOverview(
    @Req() req: Request,
    @Query('windowDays') windowDays?: string,
    @Query('horizonDays') horizonDays?: string,
    @Query('safetyBuffer') safetyBuffer?: string,
  ) {
    const p = principalOf(req);
    return this.financial.overview(p, {
      windowDays: windowDays ? Number(windowDays) : undefined,
      horizonDays: horizonDays ? Number(horizonDays) : undefined,
      safetyBuffer: safetyBuffer ? Number(safetyBuffer) : undefined,
    });
  }

  /** Prioritised collections list (advisory, explainable scoring). */
  @Get('financial/receivables')
  @RequirePermissions('intelligence:read', 'financial-report:read')
  financialReceivables(@Req() req: Request) {
    return this.financial.receivables(principalOf(req));
  }

  /** Payment-reconciliation suggestions for unapplied payments (advisory). */
  @Get('financial/reconciliation')
  @RequirePermissions('intelligence:read', 'financial-report:read')
  financialReconciliation(
    @Req() req: Request,
    @Query('tolerancePct') tolerancePct?: string,
  ) {
    return this.financial.reconciliation(principalOf(req), {
      tolerancePct: tolerancePct ? Number(tolerancePct) : undefined,
    });
  }

  /** Product gross-margin intelligence with recent/prior trend split. */
  @Get('financial/profitability')
  @RequirePermissions('intelligence:read', 'financial-report:read')
  financialProfitability(
    @Req() req: Request,
    @Query('windowDays') windowDays?: string,
  ) {
    return this.financial.profitability(principalOf(req), {
      windowDays: windowDays ? Number(windowDays) : undefined,
    });
  }

  /** Cycle-count prioritisation (value, movement, staleness, shrinkage). */
  @Get('financial/stock-counts')
  @RequirePermissions('intelligence:read', 'financial-report:read')
  financialStockCounts(@Req() req: Request) {
    return this.financial.stockCountPriorities(principalOf(req));
  }

  /* ----------------------- Phase 7e conversational assistant ---------------- */

  /** Self-describing assistant capabilities + provider + usage limits. */
  @Get('assistant/capabilities')
  @RequirePermissions('intelligence:read')
  assistantCapabilities(@Req() req: Request) {
    return this.assistant.capabilities(principalOf(req));
  }

  /**
   * Natural-language business question. Fixed intent catalog only —
   * user text never becomes SQL; each intent is permission-checked and
   * usage-limited; answers are deterministic with optional AI re-phrasing.
   */
  @Post('assistant/query')
  @RequirePermissions('intelligence:read')
  async assistantQuery(@Req() req: Request, @Body() body: unknown) {
    const dto = parseBody(AssistantQuerySchema, body);
    return this.assistant.query(principalOf(req), dto.question);
  }

  /** Daily management briefing (deterministic, no external AI needed). */
  @Get('assistant/briefing')
  @RequirePermissions('intelligence:read')
  assistantBriefing(@Req() req: Request) {
    return this.assistant.briefing(principalOf(req));
  }

  /**
   * OCR-assisted supplier invoice extraction → REVIEW DRAFT ONLY.
   * Image input is refused until a verified OCR transport is available.
   * Never posts — extraction feeds manual entry through the purchasing workflow.
   */
  @Post('assistant/extract-invoice')
  @RequirePermissions('intelligence:read')
  async assistantExtractInvoice(@Req() req: Request, @Body() body: unknown) {
    const dto = parseBody(ExtractInvoiceSchema, body);
    return this.assistant.extractInvoice(principalOf(req), dto);
  }

  /** Run rule evaluations now. Each rule gets its own transaction and
   *  ai_model_run audit row; a failing rule is reported, never throws the
   *  scan. The response carries the exact effective config used. */
  @Post('scan')
  @RequirePermissions('intelligence:manage')
  async scan(@Req() req: Request, @Body() body: unknown) {
    const p = principalOf(req);
    const dto = parseBody(ScanSchema, body);
    const result = await this.service.scan(p, dto.windowDays, dto.rules as IntelligenceRuleId[]);
    await this.uow.run({ tenantId: p.tenantId, userId: p.userId }, async (ctx) => {
      await ctx.audit.record({
        tenantId: p.tenantId,
        actorUserId: p.userId,
        actorDisplay: p.displayName,
        action: 'intelligence.scan',
        entityType: 'ai_model_run',
        entityId: result.runs[0]?.runId ?? '',
        details: {
          windowDays: dto.windowDays,
          rules: dto.rules.length === 0 ? [...INTELLIGENCE_RULE_IDS] : dto.rules,
          runs: result.runs.map((r) => ({
            ruleId: r.ruleId,
            status: r.status,
            created: r.alertsCreated,
            suppressed: r.alertsSuppressed,
          })),
        },
      });
    });
    return result;
  }

  /** The investigation queue, priority-ordered (critical first). */
  @Get('alerts')
  @RequirePermissions('intelligence:read')
  async alerts(@Req() req: Request, @Query() query: Record<string, string | undefined>) {
    const p = principalOf(req);
    const q = parseBody(ListQuerySchema, query);
    return this.service.listAlerts(p.tenantId, q, visibleAlertRules(p.roles));
  }

  /** Alert detail with evidence and the feedback trail. */
  @Get('alerts/:id')
  @RequirePermissions('intelligence:read')
  async alert(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    const p = principalOf(req);
    const result = await this.service.getAlert(p.tenantId, id, visibleAlertRules(p.roles));
    if (!result.alert) throw new NotFoundException('unknown alert');
    return result;
  }

  @Post('alerts/:id/acknowledge')
  @RequirePermissions('intelligence:manage')
  async acknowledge(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    return this.transition(principalOf(req), id, 'acknowledged', null);
  }

  @Post('alerts/:id/resolve')
  @RequirePermissions('intelligence:manage')
  async resolve(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const dto = parseBody(LifecycleSchema, body);
    return this.transition(principalOf(req), id, 'resolved', dto.note ?? null);
  }

  @Post('alerts/:id/dismiss')
  @RequirePermissions('intelligence:manage')
  async dismiss(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const dto = parseBody(LifecycleSchema, body);
    if (!dto.note) throw new BadRequestException('a dismissal requires a note — say why it is not actionable');
    return this.transition(principalOf(req), id, 'dismissed', dto.note);
  }

  private async transition(p: Principal, id: string, target: 'acknowledged' | 'resolved' | 'dismissed', note: string | null) {
    return this.uow.run({ tenantId: p.tenantId, userId: p.userId }, async (ctx) => {
      const existing = await ctx.query<{ status: string; rule_id: string }>(
        `SELECT status, rule_id FROM ai_alert WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, id],
      );
      const row = existing.rows[0];
      if (!row) throw new NotFoundException('unknown alert');
      if (row.status !== 'open' && row.status !== 'acknowledged') {
        throw new BadRequestException(`alert is already ${row.status} — terminal states are final`);
      }
      if (target === 'acknowledged' && row.status !== 'open') {
        throw new BadRequestException('only an open alert can be acknowledged');
      }
      const stampCols =
        target === 'acknowledged'
          ? `acknowledged_at = now(), acknowledged_by = $3`
          : `resolved_at = now(), resolved_by = $3, resolution_note = $4`;
      const params = target === 'acknowledged' ? [ctx.tenantId, id, p.userId] : [ctx.tenantId, id, p.userId, note];
      const res = await ctx.query(
        `UPDATE ai_alert SET status = '${target}', ${stampCols} WHERE tenant_id = $1 AND id = $2
         RETURNING id, status, acknowledged_at, resolved_at, resolution_note`,
        params,
      );
      await ctx.audit.record({
        tenantId: p.tenantId,
        actorUserId: p.userId,
        actorDisplay: p.displayName,
        action: `intelligence.alert_${target}`,
        entityType: 'ai_alert',
        entityId: id,
        details: { ruleId: row.rule_id, note },
      });
      return res.rows[0];
    });
  }

  /** The human feedback loop (opportunity map §4): useful/not with a
   *  reason, upserted per user — future tuning tiers read this. */
  @Post('alerts/:id/feedback')
  @RequirePermissions('intelligence:read')
  async feedback(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = principalOf(req);
    const dto = parseBody(FeedbackSchema, body);
    return this.uow.run({ tenantId: p.tenantId, userId: p.userId }, async (ctx) => {
      const alert = await ctx.query(`SELECT id FROM ai_alert WHERE tenant_id = $1 AND id = $2
          AND ($3::text[] IS NULL OR rule_id = ANY($3::text[]))`, [ctx.tenantId, id, visibleAlertRules(p.roles)]);
      if (alert.rows.length === 0) throw new NotFoundException('unknown alert');
      const res = await ctx.query(
        `INSERT INTO ai_feedback (tenant_id, alert_id, useful, reason, created_by)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, alert_id, created_by)
         DO UPDATE SET useful = EXCLUDED.useful, reason = EXCLUDED.reason
         RETURNING id, useful, reason, created_at`,
        [ctx.tenantId, id, dto.useful, dto.reason ?? null, p.userId],
      );
      await ctx.audit.record({
        tenantId: p.tenantId,
        actorUserId: p.userId,
        actorDisplay: p.displayName,
        action: 'intelligence.alert_feedback',
        entityType: 'ai_alert',
        entityId: id,
        details: { useful: dto.useful, reason: dto.reason ?? null },
      });
      return res.rows[0];
    });
  }

  /** Run ledger — every rule evaluation with its config hash and outcome. */
  @Get('runs')
  @RequirePermissions('intelligence:read')
  async runs(@Req() req: Request, @Query('limit') limit?: string) {
    const p = principalOf(req);
    const n = Math.min(Math.max(Number.parseInt(limit ?? '20', 10) || 20, 1), 100);
    return this.service.listRuns(p.tenantId, n, visibleAlertRules(p.roles));
  }
}
