/**
 * Phase 7b probabilistic demand forecasting — service layer.
 *
 * Loads demand history, positions, lead times, open POs and stock in
 * transit over the canonical ledgers (RLS-scoped UnitOfWork) and feeds
 * the PURE engine in @idepot/domain forecasting.ts. Every result is
 * ADVISORY: nothing creates purchase orders, nothing mutates financial
 * state, every recommendation carries an explanation and the exact
 * numbers behind it, and items with insufficient history say so
 * instead of fabricating forecasts.
 *
 * An ai_model_run row records the scan (version, config hash, window,
 * product count, status) — the same telemetry pattern as the 7a rules.
 */
import { Injectable, Logger } from '@nestjs/common';
import {
  aggregateDaily,
  baselineComparison,
  fingerprint,
  FORECAST_ENGINE_VERSION,
  forecastDemand,
  inventoryRecommendation,
  leadTimeDistribution,
  movingOriginBacktest,
  qtyToNumber,
  type BacktestResult,
  type ForecastResult,
  type InventoryRecommendation,
  type LeadTimeStats,
} from '@idepot/domain';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork, type UowContext } from '../db/unit-of-work.js';

export interface ForecastPrincipal {
  tenantId: string;
  userId: string;
  displayName: string;
}

export interface DemandForecastItem {
  productId: string;
  productCode: string;
  productName: string;
  warehouseId: string | null;
  onHandBase: number;
  forecast: ForecastResult;
  backtest: BacktestResult;
  baselines: Array<{ baseline: string; mae: number; wape: number }>;
  recommendation: InventoryRecommendation | { status: 'insufficient'; reason: string };
}

export interface DemandForecastReport {
  engineVersion: string;
  windowDays: number;
  horizonDays: number;
  warehouseId: string | null;
  generatedAt: string;
  generatedBy: string;
  productsConsidered: number;
  items: DemandForecastItem[];
  /** ai_model_run id of this advisory scan (telemetry only) */
  runId: string | null;
}

@Injectable()
export class DemandForecastService {
  private readonly logger = new Logger(DemandForecastService.name);

  constructor(private readonly uow: UnitOfWork) {}

  async forecast(
    principal: ForecastPrincipal,
    opts: { warehouseId?: string; windowDays?: number; horizonDays?: number; maxProducts?: number; serviceLevel?: number } = {},
  ): Promise<DemandForecastReport> {
    const windowDays = Math.min(Math.max(opts.windowDays ?? 90, 30), 365);
    const horizonDays = Math.min(Math.max(opts.horizonDays ?? 14, 1), 60);
    const maxProducts = Math.min(Math.max(opts.maxProducts ?? 50, 1), 200);
    const warehouseId = opts.warehouseId ?? null;

    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      // 1. demand history: posted invoice lines (voided excluded), daily
      const demandRows = await ctx.query<{ product_id: string; d: string; qty: string }>(
        `SELECT il.product_id, i.business_date::text AS d, SUM(il.quantity_base)::text AS qty
           FROM invoice_line il
           JOIN invoice i ON i.id = il.invoice_id
          WHERE i.status = 'posted' AND i.business_date >= CURRENT_DATE - ($2 || ' days')::interval
            AND ($1::uuid IS NULL OR i.warehouse_id = $1::uuid)
          GROUP BY il.product_id, i.business_date`,
        [warehouseId, String(windowDays)],
      );

      // 2. positions
      const balanceRows = await ctx.query<{ product_id: string; qty: string }>(
        `SELECT product_id, SUM(quantity_base)::text AS qty
           FROM stock_balance
          WHERE ($1::uuid IS NULL OR warehouse_id = $1::uuid)
          GROUP BY product_id`,
        [warehouseId],
      );

      // 3. open purchase orders (submitted..issued, not fully received)
      const openPoRows = await ctx.query<{ product_id: string; qty: string }>(
        `SELECT pol.product_id, SUM(pol.ordered_quantity_base - pol.received_quantity_base)::text AS qty
           FROM purchase_order_line pol
           JOIN purchase_order po ON po.id = pol.purchase_order_id
          WHERE po.status IN ('submitted','approved','issued','partially_received')
            AND ($1::uuid IS NULL OR po.warehouse_id = $1::uuid)
          GROUP BY pol.product_id`,
        [warehouseId],
      );

      // 4. stock in transit (transfers heading INTO the selected warehouse)
      const transitRows = await ctx.query<{ product_id: string; qty: string }>(
        `SELECT tl.product_id, SUM(tl.quantity_base - tl.received_quantity_base)::text AS qty
           FROM transfer_line tl
           JOIN transfer t ON t.id = tl.transfer_id
          WHERE t.status = 'in_transit' AND ($1::uuid IS NULL OR t.to_warehouse_id = $1::uuid)
          GROUP BY tl.product_id`,
        [warehouseId],
      );

      // 5. supplier lead times: PO submitted/approved → first goods receipt
      const leadRows = await ctx.query<{ supplier_id: string | null; product_id: string; lead_days: string }>(
        `WITH po_ga AS (
           SELECT po.supplier_id, pol.product_id, MIN(g.received_at - po.created_at) AS lead
             FROM purchase_order po
             JOIN purchase_order_line pol ON pol.purchase_order_id = po.id
             JOIN goods_receipt g ON g.purchase_order_id = po.id AND g.status = 'posted'
            WHERE po.status IN ('partially_received','received','closed')
            GROUP BY po.supplier_id, pol.product_id, po.id
         )
         SELECT supplier_id, product_id,
                ROUND(EXTRACT(epoch FROM lead) / 86400.0)::text AS lead_days
           FROM po_ga`,
      );

      // product identity
      const productRows = await ctx.query<{ id: string; code: string; name: string }>(
        `SELECT id, code, name FROM product ORDER BY code`,
      );
      const productById = new Map(productRows.rows.map((r) => [r.id, r]));

      // group demand per product and rank by total volume (bounded cost)
      const byProduct = new Map<string, Array<{ date: string; quantity: number }>>();
      for (const r of demandRows.rows) {
        const list = byProduct.get(r.product_id) ?? [];
        list.push({ date: r.d, quantity: qtyToNumber(r.qty) });
        byProduct.set(r.product_id, list);
      }
      const ranked = [...byProduct.entries()]
        .sort((a, b) => b[1].reduce((s, p) => s + p.quantity, 0) - a[1].reduce((s, p) => s + p.quantity, 0))
        .slice(0, maxProducts);

      const today = new Date().toISOString().slice(0, 10);
      const onHand = new Map(balanceRows.rows.map((r) => [r.product_id, qtyToNumber(r.qty)]));
      const onOrder = new Map(openPoRows.rows.map((r) => [r.product_id, qtyToNumber(r.qty)]));
      const transit = new Map(transitRows.rows.map((r) => [r.product_id, qtyToNumber(r.qty)]));
      const leadTimes = new Map<string, number[]>();
      for (const r of leadRows.rows) {
        const list = leadTimes.get(r.product_id) ?? [];
        list.push(Number(r.lead_days));
        leadTimes.set(r.product_id, list);
      }

      const items: DemandForecastItem[] = [];
      for (const [productId, points] of ranked) {
        const p = productById.get(productId);
        if (!p) continue;
        const daily = aggregateDaily(points, today, windowDays);
        const forecast = forecastDemand(daily, { horizonDays });
        const backtest = movingOriginBacktest(daily, { testDays: 7, folds: 3 });
        const baselines = baselineComparison(daily, 14);
        const lt = leadTimeDistribution(leadTimes.get(productId) ?? []);
        const recommendation = inventoryRecommendation({
          forecast,
          onHand: onHand.get(productId) ?? 0,
          leadTime: lt,
          serviceLevel: opts.serviceLevel ?? 0.95,
          horizonDays,
          openPurchaseOrderQuantity: onOrder.get(productId) ?? 0,
          stockInTransitQuantity: transit.get(productId) ?? 0,
        });
        items.push({
          productId,
          productCode: p.code,
          productName: p.name,
          warehouseId,
          onHandBase: onHand.get(productId) ?? 0,
          forecast,
          backtest,
          baselines,
          recommendation,
        });
      }

      // telemetry only — an advisory run record (never a financial write)
      let runId: string | null = null;
      try {
        const config = { windowDays, horizonDays, warehouseId, maxProducts, engineVersion: FORECAST_ENGINE_VERSION };
        const inserted = await ctx.query<{ id: string }>(
          `INSERT INTO ai_model_run (tenant_id, rule_id, rule_version, config, config_hash,
                                     window_from, window_to, alerts_created, alerts_suppressed,
                                     status, triggered_by, finished_at)
           VALUES ($1, 'phase7b-demand-forecast', $2, $3::jsonb, $4,
                   now() - ($5 || ' days')::interval, now(), 0, 0, 'completed', $6::uuid, now())
           RETURNING id`,
          [
            principal.tenantId,
            FORECAST_ENGINE_VERSION,
            JSON.stringify(config),
            fingerprint(JSON.stringify(config)),
            String(windowDays),
            principal.userId,
          ],
        );
        runId = inserted.rows[0]?.id ?? null;
      } catch (err) {
        // telemetry failure must never break the advisory read
        this.logger.warn(`ai_model_run telemetry insert failed: ${(err as Error).message}`);
      }

      return {
        engineVersion: FORECAST_ENGINE_VERSION,
        windowDays,
        horizonDays,
        warehouseId,
        generatedAt: new Date().toISOString(),
        generatedBy: principal.displayName,
        productsConsidered: ranked.length,
        items,
        runId,
      };
    });
  }
}
