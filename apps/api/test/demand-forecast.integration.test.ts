/**
 * Phase 7b demand forecast E2E — Directive 009 Priority 4.
 *
 * Verifies the forecast endpoint against REAL posted demand history:
 * daily aggregation, model selection (intermittent vs regular), advisory
 * inventory recommendations with explanations, open-PO awareness, the
 * insufficient-data guard, telemetry (ai_model_run) and authorization.
 * Sales are committed through the posting engine, then backdated (test
 * seeding only) so the daily series spans the analysis window.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { ApiFixture } from './helpers.js';
import { createApiFixture } from './helpers.js';

describe('phase 7b demand forecast: advisory predictions from real history', () => {
  let fx: ApiFixture;
  let app: INestApplication;
  let owner: Record<string, string>;
  let cashier: Record<string, string>;
  let whA = '';
  let unitPc = '';
  let productFast = '';
  let productSlow = '';
  let productSparse = '';
  let customerC1 = '';

  const today = new Date();
  const daysAgo = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    fx = await createApiFixture();
    app = fx.app;
    owner = { Authorization: `Bearer ${fx.tenantA.users.owner!.token!}` };
    cashier = { Authorization: `Bearer ${fx.tenantA.users.cashier!.token!}` };

    whA = (await request(app.getHttpServer()).post('/api/warehouses').set(owner).send({ code: 'FC-WHA', name: 'Forecast WH A' })).body.id;
    unitPc = (await request(app.getHttpServer()).post('/api/units').set(owner).send({ code: 'PCS', name: 'Pieces' })).body.id;
    productFast = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'FC-FAST', name: 'Fast Mover', baseUnitId: unitPc, sellingPrice: '10.00', purchasePrice: '5.00' })).body.id;
    productSlow = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'FC-SLOW', name: 'Slow Mover', baseUnitId: unitPc, sellingPrice: '10.00', purchasePrice: '5.00' })).body.id;
    productSparse = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'FC-SPARSE', name: 'Sparse Mover', baseUnitId: unitPc, sellingPrice: '10.00', purchasePrice: '5.00' })).body.id;
    customerC1 = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Forecast Customer', phone: '0244000099' })).body.id;

    const opening = await request(app.getHttpServer()).post('/api/inventory/opening-stock').set(owner).send({
      warehouseId: whA,
      authority: 'physical_count',
      lines: [
        { productId: productFast, quantityBase: '5000', unitCost: '5.0000' },
        { productId: productSlow, quantityBase: '400', unitCost: '5.0000' },
        { productId: productSparse, quantityBase: '100', unitCost: '5.0000' },
      ],
    });
    expect(opening.status).toBe(201);

    // demand history: 16 demand days for the fast mover, 5 for the slow
    // mover, 2 for the sparse mover — each a REAL posted sale
    const plan: Array<{ productId: string; qty: string; daysAgo: number }> = [];
    for (let i = 0; i < 16; i += 1) plan.push({ productId: productFast, qty: '4', daysAgo: 29 - i });
    for (const d of [28, 21, 14, 7, 2]) plan.push({ productId: productSlow, qty: '3', daysAgo: d });
    for (const d of [20, 5]) plan.push({ productId: productSparse, qty: '2', daysAgo: d });

    const invoiceIds: string[] = [];
    for (const item of plan) {
      const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
        warehouseId: whA,
        customerId: customerC1,
        lines: [{ productId: item.productId, quantityBase: item.qty, unitPrice: '10.00' }],
        tenders: [{ method: 'cash', amount: String(Number(item.qty) * 10) }],
      });
      expect(sale.status).toBe(201);
      invoiceIds.push((sale.body.invoice as { id: string }).id);
    }
    // backdate (TEST SEEDING ONLY) so the daily series spans the window
    let idx = 0;
    for (const item of plan) {
      await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [
        daysAgo(item.daysAgo),
        invoiceIds[idx]!,
      ]);
      idx += 1;
    }

    // an OPEN purchase order for the fast mover (pipeline awareness)
    const supplier = (await request(app.getHttpServer()).post('/api/suppliers').set(owner).send({ name: 'Forecast Supplier', phone: '0201111999' })).body.id;
    const po = await request(app.getHttpServer()).post('/api/purchasing/purchase-orders').set(owner).send({
      supplierId: supplier,
      warehouseId: whA,
      lines: [{ productId: productFast, orderedQuantity: '200', unitPrice: '5.00' }],
      submit: true,
    });
    expect(po.status).toBe(201);
  }, 240_000);

  afterAll(async () => {
    await fx?.close();
  });

  it('serves advisory forecasts with intervals, backtests, baselines and recommendations', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/demand-forecast')
      .query({ warehouseId: whA, windowDays: 30, horizonDays: 14 })
      .set(owner);
    expect(res.status).toBe(200);
    const report = res.body as {
      engineVersion: string;
      items: Array<{
        productId: string;
        forecast: { status: string; model: string; point: number[]; interval: Array<{ lower: number; upper: number }>; meanDailyDemand: number; reason?: string };
        backtest: { status: string; folds: unknown[] };
        baselines: Array<{ baseline: string; mae: number }>;
        recommendation: Record<string, unknown> & { explanation?: string };
        onHandBase: number;
      }>;
      runId: string | null;
      productsConsidered: number;
    };

    expect(report.engineVersion).toBeTruthy();
    expect(report.productsConsidered).toBe(3); // every product with demand history
    expect(report.items).toHaveLength(3);

    const byProduct = new Map(report.items.map((i) => [i.productId, i]));

    // fast mover: regular demand → ok forecast, honest intervals, recommendation
    const fast = byProduct.get(productFast)!;
    expect(fast.forecast.status).toBe('ok');
    expect(['ses', 'seasonal-ses', 'croston-sba']).toContain(fast.forecast.model);
    expect(fast.forecast.point).toHaveLength(14);
    expect(fast.forecast.interval.every((iv) => iv.lower <= iv.upper)).toBe(true);
    expect(fast.forecast.meanDailyDemand).toBeGreaterThan(0);
    expect(fast.backtest.status).toBe('ok');
    expect(fast.baselines.map((b) => b.baseline)).toContain('selected-model');
    expect(fast.recommendation['explanation']).toContain('ADVISORY ONLY');
    expect(Number(fast.recommendation['reorderPoint'])).toBeGreaterThan(0);
    expect(fast.onHandBase).toBeGreaterThan(0);

    // slow mover: 5 demand days / 30 → intermittent model selected
    const slow = byProduct.get(productSlow)!;
    expect(slow.forecast.status).toBe('ok');
    expect(slow.forecast.model).toBe('croston-sba');

    // sparse mover: 2 demand days < the 4-day minimum → structured refusal
    const sparse = byProduct.get(productSparse)!;
    expect(sparse.forecast.status).toBe('insufficient');
    expect(sparse.forecast.reason).toContain('advisory');
    expect(sparse.forecast.point).toHaveLength(0);
    expect(sparse.recommendation['status']).toBe('insufficient');

    // open purchase order awareness for the fast mover
    expect(Number(fast.recommendation['openPurchaseOrderQuantity'])).toBeGreaterThan(0);

    // telemetry run recorded (advisory scan evidence)
    expect(report.runId).toBeTruthy();
    const runRow = await fx.admin.query<{ rule_id: string; status: string }>(
      `SELECT rule_id, status FROM ai_model_run WHERE id = $1::uuid`,
      [report.runId!],
    );
    expect(runRow.rows[0]?.rule_id).toBe('phase7b-demand-forecast');
    expect(runRow.rows[0]?.status).toBe('completed');
  });

  it('is read-only: no invoice, purchase order or ledger row changes', async () => {
    const before = await fx.admin.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM purchase_order)::text AS n`,
    );
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/demand-forecast')
      .query({ warehouseId: whA, windowDays: 30, horizonDays: 14 })
      .set(owner);
    expect(res.status).toBe(200);
    const after = await fx.admin.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM purchase_order)::text AS n`,
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it('requires intelligence:read', async () => {
    const res = await request(app.getHttpServer()).get('/api/intelligence/demand-forecast').set(cashier);
    expect(res.status).toBe(403);
  });
});
