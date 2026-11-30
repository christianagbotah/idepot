/**
 * Phase 7c procurement intelligence E2E — Directive 010 Priority 2.
 *
 * Verifies supplier scorecards, price trends, reorder recommendations
 * and the CONTROLLED conversion endpoint against REAL purchasing data:
 * purchase orders approved and received through the actual lifecycle,
 * posted goods receipts with real unit costs, backdated (test seeding
 * only) so lead-time observations span realistic gaps.
 *
 * The conversion test asserts the DRAFT-ONLY invariant: the created PO
 * is never submitted/approved, carries provenance notes and an
 * intelligence.procurement_convert audit record.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { ApiFixture } from './helpers.js';
import { createApiFixture } from './helpers.js';

describe('phase 7c procurement intelligence: scorecards, trends, controlled conversion', () => {
  let fx: ApiFixture;
  let app: INestApplication;
  let owner: Record<string, string>;
  let cashier: Record<string, string>;
  let auditor: Record<string, string>;
  let whA = '';
  let unitPc = '';
  let productP = '';
  let productQ = '';
  let customerC1 = '';
  let supplierFast = '';
  let supplierSlow = '';
  let poFast = '';
  let poFastLine = '';
  let poSlow = '';
  let poSlowLine = '';

  const today = new Date();
  const daysAgo = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  const daysAgoIso = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString();

  beforeAll(async () => {
    fx = await createApiFixture();
    app = fx.app;
    owner = { Authorization: `Bearer ${fx.tenantA.users.owner!.token!}` };
    cashier = { Authorization: `Bearer ${fx.tenantA.users.cashier!.token!}` };
    auditor = { Authorization: `Bearer ${fx.tenantA.users.auditor!.token!}` };

    whA = (await request(app.getHttpServer()).post('/api/warehouses').set(owner).send({ code: 'PRC-WHA', name: 'Procurement WH' })).body.id;
    unitPc = (await request(app.getHttpServer()).post('/api/units').set(owner).send({ code: 'PCS', name: 'Pieces' })).body.id;
    productP = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'PRC-P', name: 'Procured Fast Mover', baseUnitId: unitPc, sellingPrice: '12.00', purchasePrice: '8.00' })).body.id;
    productQ = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'PRC-Q', name: 'Single-source Item', baseUnitId: unitPc, sellingPrice: '20.00', purchasePrice: '15.00' })).body.id;
    customerC1 = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Procurement Customer', phone: '0244000077' })).body.id;
    supplierFast = (await request(app.getHttpServer()).post('/api/suppliers').set(owner).send({ name: 'Reliable Fast Supplier', phone: '0201111777' })).body.id;
    supplierSlow = (await request(app.getHttpServer()).post('/api/suppliers').set(owner).send({ name: 'Slow Pricier Supplier', phone: '0201111888' })).body.id;

    // opening 80: covers the 64-unit demand history, leaving a LOW
    // post-sale balance (16) so the reorder recommendation is positive
    const opening = await request(app.getHttpServer()).post('/api/inventory/opening-stock').set(owner).send({
      warehouseId: whA,
      authority: 'physical_count',
      lines: [{ productId: productP, quantityBase: '80', unitCost: '8.0000' }],
    });
    expect(opening.status).toBe(201);

    // demand history: 16 real sales of 4 units over the last 29 days
    const plan: Array<{ productId: string; qty: string; daysAgo: number }> = [];
    for (let i = 0; i < 16; i += 1) plan.push({ productId: productP, qty: '4', daysAgo: 29 - i });
    const invoiceIds: string[] = [];
    for (const item of plan) {
      const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
        warehouseId: whA,
        customerId: customerC1,
        lines: [{ productId: item.productId, quantityBase: item.qty, unitPrice: '12.00' }],
        tenders: [{ method: 'cash', amount: String(Number(item.qty) * 12) }],
      });
      expect(sale.status).toBe(201);
      invoiceIds.push((sale.body.invoice as { id: string }).id);
    }
    for (let i = 0; i < plan.length; i += 1) {
      await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [
        daysAgo(plan[i]!.daysAgo),
        invoiceIds[i]!,
      ]);
    }

    // supplier FAST: PO created 10 days ago, expected 5 days later, received in 4 days (on time, cheap 8.00)
    const po1 = await request(app.getHttpServer()).post('/api/purchasing/purchase-orders').set(owner).send({
      supplierId: supplierFast,
      warehouseId: whA,
      expectedDate: daysAgo(5),
      lines: [{ productId: productP, orderedQuantity: '50', unitPrice: '8.00' }],
      submit: true,
    });
    expect(po1.status).toBe(201);
    poFast = po1.body.id;
    poFastLine = po1.body.lines[0].id;
    expect((await request(app.getHttpServer()).post(`/api/purchasing/purchase-orders/${poFast}/approve`).set(owner).send({})).status).toBe(201);
    const grn1 = await request(app.getHttpServer()).post('/api/purchasing/grns').set(owner).send({
      purchaseOrderId: poFast,
      supplierId: supplierFast,
      warehouseId: whA,
      businessDate: daysAgo(6),
      lines: [{ purchaseOrderLineId: poFastLine, productId: productP, receivedQuantity: '50', unitCost: '8.00' }],
    });
    expect(grn1.status).toBe(201);

    // supplier SLOW: PO created 20 days ago, expected 5 days later, received in 15 days (late, pricey 12.00)
    const po2 = await request(app.getHttpServer()).post('/api/purchasing/purchase-orders').set(owner).send({
      supplierId: supplierSlow,
      warehouseId: whA,
      expectedDate: daysAgo(15),
      lines: [{ productId: productP, orderedQuantity: '50', unitPrice: '12.00' }],
      submit: true,
    });
    expect(po2.status).toBe(201);
    poSlow = po2.body.id;
    poSlowLine = po2.body.lines[0].id;
    expect((await request(app.getHttpServer()).post(`/api/purchasing/purchase-orders/${poSlow}/approve`).set(owner).send({})).status).toBe(201);
    const grn2 = await request(app.getHttpServer()).post('/api/purchasing/grns').set(owner).send({
      purchaseOrderId: poSlow,
      supplierId: supplierSlow,
      warehouseId: whA,
      businessDate: daysAgo(5),
      lines: [{ purchaseOrderLineId: poSlowLine, productId: productP, receivedQuantity: '50', unitCost: '12.00' }],
    });
    expect(grn2.status).toBe(201);

    // single-source product receipt for the neutral-price assertion
    const po3 = await request(app.getHttpServer()).post('/api/purchasing/purchase-orders').set(owner).send({
      supplierId: supplierFast,
      warehouseId: whA,
      expectedDate: daysAgo(2),
      lines: [{ productId: productQ, orderedQuantity: '10', unitPrice: '15.00' }],
      submit: true,
    });
    expect(po3.status).toBe(201);
    const po3Id = po3.body.id as string;
    expect((await request(app.getHttpServer()).post(`/api/purchasing/purchase-orders/${po3Id}/approve`).set(owner).send({})).status).toBe(201);
    const grn3 = await request(app.getHttpServer()).post('/api/purchasing/grns').set(owner).send({
      purchaseOrderId: po3Id,
      supplierId: supplierFast,
      warehouseId: whA,
      businessDate: daysAgo(3),
      lines: [{ productId: productQ, receivedQuantity: '10', unitCost: '15.00' }],
    });
    expect(grn3.status).toBe(201);

    // TEST SEEDING ONLY: backdate order and delivery moments so the
    // observed lead times are 4 days (fast, within the 5-day expectation)
    // and 15 days (slow, beyond the 5-day expectation)
    await fx.admin.query(`UPDATE purchase_order SET created_at = $1::timestamptz WHERE id = $2::uuid`, [daysAgoIso(10), poFast]);
    await fx.admin.query(`UPDATE goods_receipt SET received_at = $1::timestamptz WHERE purchase_order_id = $2::uuid`, [daysAgoIso(6), poFast]);
    await fx.admin.query(`UPDATE purchase_order SET created_at = $1::timestamptz WHERE id = $2::uuid`, [daysAgoIso(20), poSlow]);
    await fx.admin.query(`UPDATE goods_receipt SET received_at = $1::timestamptz WHERE purchase_order_id = $2::uuid`, [daysAgoIso(5), poSlow]);
  }, 240_000);

  afterAll(async () => {
    await fx?.close();
  });

  it('scores suppliers from real receipts: on-time rate, lead times, peer-relative price', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/procurement/suppliers')
      .query({ windowDays: 365 })
      .set(owner);
    expect(res.status).toBe(200);
    const report = res.body as {
      suppliers: Array<{
        supplierId: string;
        supplierName: string;
        deliveries: number;
        onTimeRate: number | null;
        p50LeadDays: number | null;
        p90LeadDays: number | null;
        fillRate: number | null;
        score: number;
        components: { delivery: number; fill: number; rejection: number; price: number };
        explanation: string;
      }>;
      weights: Record<string, number>;
    };

    expect(report.suppliers).toHaveLength(2);
    const fast = report.suppliers.find((s) => s.supplierId === supplierFast)!;
    const slow = report.suppliers.find((s) => s.supplierId === supplierSlow)!;

    expect(fast.deliveries).toBe(2); // productP + productQ receipts
    expect(fast.onTimeRate).not.toBeNull();
    expect(fast.onTimeRate!).toBeGreaterThan(0); // 4-day delivery vs 5-day expectation
    expect(fast.p90LeadDays).not.toBeNull();
    expect(fast.components.price).toBeGreaterThan(50); // cheaper than peer on the shared product
    expect(fast.explanation).toContain('delivery');

    expect(slow.deliveries).toBe(1);
    expect(slow.onTimeRate).toBe(0); // 15-day delivery vs 5-day expectation → late
    expect(slow.components.delivery).toBeLessThan(fast.components.delivery);
    expect(slow.components.price).toBeLessThan(50); // pricier than peer
    expect(slow.score).toBeLessThan(fast.score);
  });

  it('reports observed unit-cost trends per product and supplier', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/procurement/price-trends')
      .query({ windowDays: 365 })
      .set(owner);
    expect(res.status).toBe(200);
    const report = res.body as { products: Array<{ productId: string; supplierId: string | null; trend: { samples: number; direction: string; last: number | null } }> };

    const pFast = report.products.find((t) => t.productId === productP && t.supplierId === supplierFast)!;
    const pSlow = report.products.find((t) => t.productId === productP && t.supplierId === supplierSlow)!;
    expect(pFast.trend.samples).toBe(1);
    expect(pFast.trend.last).toBe(8);
    expect(pSlow.trend.last).toBe(12);
    const qFast = report.products.find((t) => t.productId === productQ)!;
    expect(qFast.trend.samples).toBe(1);
  });

  it('joins reorder recommendations with supplier evidence and urgency', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/procurement/recommendations')
      .set(owner);
    expect(res.status).toBe(200);
    const report = res.body as {
      items: Array<{
        productId: string;
        recommendedOrderQuantity: number;
        urgency: string;
        stockoutProbability: number | null;
        selection: { supplierId: string | null; rationale: string };
        candidates: Array<{ supplierId: string; score: number; latestUnitPrice: number | null }>;
        explanation: string;
      }>;
      forecastRunId: string | null;
    };

    const rec = report.items.find((i) => i.productId === productP);
    expect(rec).toBeTruthy();
    expect(rec!.recommendedOrderQuantity).toBeGreaterThan(0);
    expect(rec!.stockoutProbability).not.toBeNull();
    // two real suppliers have delivered this product
    expect(rec!.candidates.length).toBeGreaterThanOrEqual(2);
    expect(rec!.selection.supplierId).toBeTruthy();
    expect(rec!.selection.rationale).toBeTruthy();
    expect(report.forecastRunId).toBeTruthy(); // ai_model_run telemetry recorded
  });

  it('converts an approved recommendation into a DRAFT PO through the controlled workflow', async () => {
    const recs = await request(app.getHttpServer())
      .get('/api/intelligence/procurement/recommendations')
      .set(owner);
    const rec = (recs.body as { items: Array<{ productId: string; recommendedOrderQuantity: number; selection: { supplierId: string | null } }> })
      .items.find((i) => i.productId === productP)!;
    expect(rec).toBeTruthy();

    const res = await request(app.getHttpServer())
      .post('/api/intelligence/procurement/convert-to-draft-po')
      .set(owner)
      .send({
        supplierId: rec.selection.supplierId,
        warehouseId: whA,
        lines: [
          {
            productId: rec.productId,
            orderedQuantity: String(rec.recommendedOrderQuantity),
            unitPrice: '8.0000',
            fromRecommendation: true,
          },
        ],
      });
    expect(res.status).toBe(201);
    const po = res.body.purchaseOrder as { id: string; code: string; status: string; notes: string };
    expect(po.status).toBe('draft'); // NEVER submitted — human approval required
    expect(po.code).toMatch(/^PO\d+$/);
    expect(po.notes).toContain('procurement intelligence');

    // provenance audit record exists (entity_id is a text column)
    const audit = await fx.admin.query(
      `SELECT action, entity_type, entity_id, details FROM audit_event
        WHERE action = 'intelligence.procurement_convert' AND entity_id = $1`,
      [po.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect((audit.rows[0]!.details as Record<string, unknown>).source).toBe('phase7c-procurement-recommendations');
  });

  it('rejects conversion without purchasing:write (auditor has intelligence:read only)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/procurement/convert-to-draft-po')
      .set(auditor)
      .send({
        supplierId: supplierFast,
        warehouseId: whA,
        lines: [{ productId: productP, orderedQuantity: '1.000000', unitPrice: '8.0000' }],
      });
    expect(res.status).toBe(403);
  });

  it('blocks cashier from procurement intelligence reads entirely', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/procurement/suppliers')
      .set(cashier);
    expect(res.status).toBe(403);
  });

  it('validates the conversion payload (bad uuid and bad money format fail closed)', async () => {
    const badUuid = await request(app.getHttpServer())
      .post('/api/intelligence/procurement/convert-to-draft-po')
      .set(owner)
      .send({
        supplierId: 'not-a-uuid',
        warehouseId: whA,
        lines: [{ productId: productP, orderedQuantity: '1.000000', unitPrice: '8.0000' }],
      });
    expect(badUuid.status).toBe(400);

    const badMoney = await request(app.getHttpServer())
      .post('/api/intelligence/procurement/convert-to-draft-po')
      .set(owner)
      .send({
        supplierId: supplierFast,
        warehouseId: whA,
        lines: [{ productId: productP, orderedQuantity: '1.000000', unitPrice: '8; DROP TABLE x' }],
      });
    expect(badMoney.status).toBe(400);

    const badQty = await request(app.getHttpServer())
      .post('/api/intelligence/procurement/convert-to-draft-po')
      .set(owner)
      .send({
        supplierId: supplierFast,
        warehouseId: whA,
        lines: [{ productId: productP, orderedQuantity: '-5', unitPrice: '8.0000' }],
      });
    expect(badQty.status).toBe(400);
  });
});
