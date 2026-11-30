/**
 * Phase 7c / Directive 010 Priority 2 — procurement intelligence service.
 *
 * Reads REAL purchasing history (purchase orders, posted goods receipts,
 * receipt unit costs) over the RLS-scoped UnitOfWork and feeds the PURE
 * engine in @idepot/domain procurement-intelligence.ts.
 *
 * Two of the three read paths are advisory like the rest of Phase 7.
 * The conversion endpoint is the ONLY write, and it is deliberately
 * narrow: it creates a DRAFT purchase order (never submitted/approved)
 * through the existing controlled PurchaseOrderService with its own
 * RBAC gate, then records an intelligence.audit event. No autonomous
 * purchasing happens anywhere.
 */
import { Injectable, Logger } from '@nestjs/common';
import {
  purchasePriceTrend,
  selectSupplier,
  supplierPerformance,
  type PricePoint,
  type ProcurementObservation,
  type SupplierCandidate,
  type SupplierPerformance,
  type SupplierPerformanceReport,
} from '@idepot/domain';
import type { CreatePurchaseOrder, PurchaseOrderDto } from '@idepot/contracts';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork, type UowContext } from '../db/unit-of-work.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { PurchaseOrderService } from '../purchasing/purchase.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { DemandForecastService } from './forecast.service.js';
import type { ForecastPrincipal } from './forecast.service.js';

export type ProcurementPrincipal = ForecastPrincipal;

export type SupplierScoreRow = SupplierPerformance & {
  supplierName: string;
  supplierCode: string | null;
};

export interface ProcurementSupplierReport {
  generatedAt: string;
  windowDays: number;
  weights: SupplierPerformanceReport['weights'];
  suppliers: SupplierScoreRow[];
  runId: string | null;
}

export interface PriceTrendRow {
  productId: string;
  productCode: string;
  productName: string;
  supplierId: string | null;
  supplierName: string | null;
  trend: ReturnType<typeof purchasePriceTrend>;
}

export interface PriceTrendReport {
  generatedAt: string;
  windowDays: number;
  products: PriceTrendRow[];
}

export interface ProcurementRecommendationRow {
  productId: string;
  productCode: string;
  productName: string;
  recommendedOrderQuantity: number;
  onHandBase: number;
  unitCost: number | null;
  stockoutProbability: number | null;
  daysOfSupply: number | null;
  urgency: 'urgent' | 'normal';
  explanation: string;
  selection: ReturnType<typeof selectSupplier>;
  candidates: Array<SupplierCandidate & { supplierName: string }>;
}

export interface ProcurementRecommendationReport {
  generatedAt: string;
  items: ProcurementRecommendationRow[];
  forecastRunId: string | null;
}

export interface ConvertToDraftPoInput {
  supplierId: string;
  warehouseId: string;
  expectedDate?: string;
  notes?: string;
  lines: Array<{
    productId: string;
    /** positive decimal(18,6) string — the wire format of purchase quantities */
    orderedQuantity: string;
    unitPrice: string;
    expectedDate?: string;
    /** provenance of the line — always present for converted recommendations */
    fromRecommendation?: boolean;
  }>;
}

@Injectable()
export class ProcurementIntelligenceService {
  private readonly logger = new Logger(ProcurementIntelligenceService.name);

  constructor(
    private readonly uow: UnitOfWork,
    // Nest DI needs the runtime class (emitDecoratorMetadata)
    private readonly forecasts: DemandForecastService,
    private readonly purchaseOrders: PurchaseOrderService,
  ) {}

  /** Supplier scorecards from posted goods receipts vs purchase orders. */
  async supplierScores(
    principal: ProcurementPrincipal,
    opts: { windowDays?: number } = {},
  ): Promise<ProcurementSupplierReport> {
    const windowDays = Math.min(Math.max(opts.windowDays ?? 365, 30), 1095);
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      // one observation per (PO, receipt) pair: delivery moment, lead time,
      // quantities and the unit cost actually recorded on the receipt line
      const rows = await ctx.query<{
        supplier_id: string;
        product_id: string;
        ordered_at: string;
        received_at: string;
        lead_days: string;
        expected_date: string | null;
        ordered_qty: string;
        received_qty: string;
        rejected_qty: string;
        unit_price: string;
      }>(
        `WITH po_receipt AS (
           SELECT g.id AS gr_id, g.supplier_id, g.received_at, po.created_at AS ordered_at,
                  po.expected_date
             FROM goods_receipt g
             JOIN purchase_order po ON po.id = g.purchase_order_id
            WHERE g.status = 'posted' AND po.status IN ('partially_received','received','closed')
              AND g.received_at >= now() - ($1::int || ' days')::interval
         ),
         gr_lines AS (
           SELECT r.supplier_id, r.ordered_at, r.received_at, r.expected_date,
                  EXTRACT(epoch FROM (r.received_at - r.ordered_at)) / 86400.0 AS lead_days,
                  pol.product_id,
                  SUM(gl.received_quantity_base) AS received_qty,
                  SUM(gl.rejected_quantity_base) AS rejected_qty,
                  MAX(pol.ordered_quantity_base) AS ordered_qty,
                  MAX(gl.unit_cost) AS unit_price
             FROM po_receipt r
             JOIN goods_receipt_line gl ON gl.goods_receipt_id = r.gr_id
             LEFT JOIN purchase_order_line pol ON pol.id = gl.purchase_order_line_id
            GROUP BY r.supplier_id, r.ordered_at, r.received_at, r.expected_date, r.gr_id, lead_days, pol.product_id
         )
         SELECT supplier_id, product_id, ordered_at::text, received_at::text,
                ROUND(lead_days)::text AS lead_days, expected_date::text,
                ordered_qty::text, received_qty::text, rejected_qty::text, unit_price::text
           FROM gr_lines`,
        [windowDays],
      );

      const observations: ProcurementObservation[] = rows.rows.map((r) => {
        const expected = r.expected_date
          ? (new Date(`${r.expected_date}T23:59:59Z`).getTime() - new Date(r.ordered_at).getTime()) / 86_400_000
          : null;
        return {
          supplierId: r.supplier_id,
          productId: r.product_id,
          orderedAt: r.ordered_at,
          receivedAt: r.received_at,
          leadDays: Math.max(0, Number(r.lead_days)),
          agreedLeadDays: expected != null && Number.isFinite(expected) ? Math.max(0, Math.round(expected)) : null,
          orderedQty: Number(r.ordered_qty),
          receivedQty: Number(r.received_qty),
          rejectedQty: Number(r.rejected_qty),
          unitPrice: Number(r.unit_price),
        };
      });

      const report = supplierPerformance(observations);
      const supplierRows = await ctx.query<{ id: string; name: string; code: string | null }>(
        `SELECT id, name, code FROM supplier`,
      );
      const byId = new Map(supplierRows.rows.map((s) => [s.id, s]));

      const runId = await this.recordRun(ctx, principal, 'phase7c-procurement-scores', {
        windowDays,
        suppliers: report.suppliers.length,
      });

      return {
        generatedAt: report.generatedAt,
        windowDays,
        weights: report.weights,
        suppliers: report.suppliers.map((s) => ({
          ...s,
          supplierName: byId.get(s.supplierId)?.name ?? '(unknown supplier)',
          supplierCode: byId.get(s.supplierId)?.code ?? null,
        })),
        runId,
      };
    });
  }

  /** Observed unit-cost trends per product (optionally per supplier). */
  async priceTrends(
    principal: ProcurementPrincipal,
    opts: { windowDays?: number; productId?: string } = {},
  ): Promise<PriceTrendReport> {
    const windowDays = Math.min(Math.max(opts.windowDays ?? 365, 30), 1095);
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const rows = await ctx.query<{
        product_id: string;
        product_code: string;
        product_name: string;
        supplier_id: string | null;
        supplier_name: string | null;
        d: string;
        unit_cost: string;
      }>(
        `SELECT gl.product_id, p.code AS product_code, p.name AS product_name,
                g.supplier_id, s.name AS supplier_name,
                g.business_date::text AS d, gl.unit_cost::text
           FROM goods_receipt_line gl
           JOIN goods_receipt g ON g.id = gl.goods_receipt_id AND g.status = 'posted'
           JOIN product p ON p.id = gl.product_id
           LEFT JOIN supplier s ON s.id = g.supplier_id
          WHERE g.received_at >= now() - ($1::int || ' days')::interval
            AND ($2::uuid IS NULL OR gl.product_id = $2::uuid)
          ORDER BY g.business_date`,
        [windowDays, opts.productId ?? null],
      );

      const byKey = new Map<string, { meta: Omit<PriceTrendRow, 'trend'>; points: PricePoint[] }>();
      for (const r of rows.rows) {
        const key = `${r.product_id}|${r.supplier_id ?? ''}`;
        const entry = byKey.get(key) ?? {
          meta: {
            productId: r.product_id,
            productCode: r.product_code,
            productName: r.product_name,
            supplierId: r.supplier_id,
            supplierName: r.supplier_name,
          },
          points: [],
        };
        entry.points.push({ date: r.d, unitPrice: Number(r.unit_cost) });
        byKey.set(key, entry);
      }

      return {
        generatedAt: new Date().toISOString(),
        windowDays,
        products: [...byKey.values()].map((e) => ({
          ...e.meta,
          trend: purchasePriceTrend(e.points),
        })),
      };
    });
  }

  /**
   * Purchase recommendations: the demand-forecast order-up-to quantities
   * joined with supplier evidence (scores + latest observed price per
   * product per supplier). ADVISORY — nothing is ordered automatically.
   */
  async recommendations(
    principal: ProcurementPrincipal,
    opts: { windowDays?: number; horizonDays?: number; maxProducts?: number; serviceLevel?: number; urgentStockoutProbability?: number } = {},
  ): Promise<ProcurementRecommendationReport> {
    const urgentThreshold = opts.urgentStockoutProbability ?? 0.5;
    const forecast = await this.forecasts.forecast(principal, {
      windowDays: opts.windowDays,
      horizonDays: opts.horizonDays,
      maxProducts: opts.maxProducts,
      serviceLevel: opts.serviceLevel,
    });

    const candidatesByProduct = new Map<string, Array<SupplierCandidate & { supplierName: string }>>();
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      // supplier evidence: composite score + P90 lead + latest price per product
      const scores = await this.supplierScores(principal, {});
      const priceRows = await ctx.query<{
        product_id: string;
        supplier_id: string;
        latest_price: string;
      }>(
        `SELECT DISTINCT ON (gl.product_id, g.supplier_id)
                gl.product_id, g.supplier_id, gl.unit_cost::text AS latest_price
           FROM goods_receipt_line gl
           JOIN goods_receipt g ON g.id = gl.goods_receipt_id AND g.status = 'posted'
          WHERE g.received_at >= now() - ('730 days')::interval
          ORDER BY gl.product_id, g.supplier_id, g.received_at DESC`,
      );
      const latestPrice = new Map<string, number>();
      for (const r of priceRows.rows) {
        latestPrice.set(`${r.product_id}|${r.supplier_id}`, Number(r.latest_price));
      }

      for (const s of scores.suppliers) {
        // candidates get every product the supplier has ever delivered
        const products = await ctx.query<{ product_id: string }>(
          `SELECT DISTINCT gl.product_id
             FROM goods_receipt_line gl
             JOIN goods_receipt g ON g.id = gl.goods_receipt_id AND g.status = 'posted'
            WHERE g.supplier_id = $1::uuid`,
          [s.supplierId],
        );
        for (const p of products.rows) {
          const list = candidatesByProduct.get(p.product_id) ?? [];
          list.push({
            supplierId: s.supplierId,
            supplierName: s.supplierName,
            score: s.score,
            p90LeadDays: s.p90LeadDays,
            latestUnitPrice: latestPrice.get(`${p.product_id}|${s.supplierId}`) ?? null,
          });
          candidatesByProduct.set(p.product_id, list);
        }
      }

      const items: ProcurementRecommendationRow[] = [];
      for (const item of forecast.items) {
        if (item.forecast.status !== 'ok') continue;
        if (!('recommendedOrderQuantity' in item.orderUpTo)) continue;
        if (item.orderUpTo.recommendedOrderQuantity <= 0) continue;
        const rec = 'stockoutProbability' in item.recommendation ? item.recommendation : null;
        const stockout = rec ? rec.stockoutProbability : null;
        const candidates = candidatesByProduct.get(item.productId) ?? [];
        const urgent = stockout != null && stockout >= urgentThreshold;
        items.push({
          productId: item.productId,
          productCode: item.productCode,
          productName: item.productName,
          recommendedOrderQuantity: item.orderUpTo.recommendedOrderQuantity,
          onHandBase: item.onHandBase,
          unitCost: item.unitCost,
          stockoutProbability: stockout,
          daysOfSupply: rec ? rec.daysOfSupply : null,
          urgency: urgent ? 'urgent' : 'normal',
          explanation: item.orderUpTo.explanation,
          selection: selectSupplier(candidates, { urgent }),
          candidates,
        });
      }

      items.sort((a, b) => {
        if (a.urgency !== b.urgency) return a.urgency === 'urgent' ? -1 : 1;
        return (b.stockoutProbability ?? 0) - (a.stockoutProbability ?? 0);
      });

      return { generatedAt: new Date().toISOString(), items, forecastRunId: forecast.runId };
    });
  }

  /**
   * THE ONLY WRITE IN THIS MODULE. Converts approved recommendations
   * into a DRAFT purchase order through the existing controlled
   * purchasing workflow (validation, tenant refs, sequence, audit).
   * Never submits, never approves — the draft must go through the
   * normal PO lifecycle with human authorization.
   */
  async convertToDraftPo(
    principal: ProcurementPrincipal,
    input: ConvertToDraftPoInput,
  ): Promise<{ purchaseOrder: PurchaseOrderDto; auditEventId: string }> {
    const dto: CreatePurchaseOrder = {
      supplierId: input.supplierId,
      warehouseId: input.warehouseId,
      expectedDate: input.expectedDate,
      notes:
        input.notes ??
        'Draft raised from procurement intelligence recommendations (Phase 7c, advisory).',
      lines: input.lines.map((l) => ({
        productId: l.productId,
        orderedQuantity: l.orderedQuantity,
        unitPrice: l.unitPrice,
        expectedDate: l.expectedDate,
      })),
      submit: false, // DRAFT ONLY — submission stays a human decision
    };

    const po = await this.purchaseOrders.createPurchaseOrder(
      {
        userId: principal.userId,
        tenantId: principal.tenantId,
        displayName: principal.displayName,
      },
      dto,
    );

    // provenance audit record pointing at the advisory source
    const auditEventId = await this.uow.run({ tenantId: principal.tenantId, userId: principal.userId }, async (ctx) => {
      await ctx.audit.record({
        tenantId: principal.tenantId,
        actorUserId: principal.userId,
        actorDisplay: principal.displayName,
        action: 'intelligence.procurement_convert',
        entityType: 'purchase_order',
        entityId: po.id,
        details: {
          source: 'phase7c-procurement-recommendations',
          lines: input.lines.length,
          fromRecommendation: input.lines.every((l) => l.fromRecommendation),
          draftCode: po.code,
        },
      });
      return po.id;
    });

    return { purchaseOrder: po, auditEventId };
  }

  /** ai_model_run telemetry for every advisory scan (never a financial write). */
  private async recordRun(
    ctx: UowContext,
    principal: ProcurementPrincipal,
    ruleId: string,
    config: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const res = await ctx.query<{ id: string }>(
        `INSERT INTO ai_model_run (tenant_id, rule_id, rule_version, config, config_hash,
                                   window_from, window_to, alerts_created, alerts_suppressed,
                                   status, triggered_by, finished_at)
         VALUES ($1, $2, '1.0.0', $3::jsonb, md5($3::text),
                 now() - interval '365 days', now(), 0, 0, 'completed', $4::uuid, now())
         RETURNING id`,
        [principal.tenantId, ruleId, JSON.stringify(config), principal.userId],
      );
      return res.rows[0]?.id ?? null;
    } catch (err) {
      this.logger.warn(`ai_model_run telemetry insert failed: ${(err as Error).message}`);
      return null;
    }
  }
}
