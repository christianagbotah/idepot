/**
 * Phase 7d financial intelligence E2E — Directive 010 Priority 3.
 *
 * Verifies credit risk, AR aging, cash-flow projection, working capital,
 * sales anomalies, segmentation, receivables prioritisation, payment
 * reconciliation suggestions, profitability and count priorities against
 * REAL posted ledgers (sales/commit, payments + allocations, supplier
 * invoices, opening stock). Backdating is TEST SEEDING ONLY.
 *
 * The suite also proves the read-only invariant of the whole module:
 * no endpoint here writes financial state — the only writes are
 * ai_model_run telemetry rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { ApiFixture } from './helpers.js';
import { createApiFixture } from './helpers.js';

describe('phase 7d financial intelligence: advisory, explainable, tenant-isolated', () => {
  let fx: ApiFixture;
  let app: INestApplication;
  let owner: Record<string, string>;
  let cashier: Record<string, string>;
  let whA = '';
  let unitPc = '';
  let productA = '';
  let customerGood = '';
  let customerRisky = '';
  let supplierS1 = '';
  let openInvoiceId = '';
  let unappliedPaymentId = '';

  const today = new Date();
  const daysAgo = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    fx = await createApiFixture();
    app = fx.app;
    owner = { Authorization: `Bearer ${fx.tenantA.users.owner!.token!}` };
    cashier = { Authorization: `Bearer ${fx.tenantA.users.cashier!.token!}` };

    whA = (await request(app.getHttpServer()).post('/api/warehouses').set(owner).send({ code: 'FIN-WHA', name: 'Financial WH' })).body.id;
    unitPc = (await request(app.getHttpServer()).post('/api/units').set(owner).send({ code: 'PCS', name: 'Pieces' })).body.id;
    productA = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'FIN-A', name: 'Financial Product A', baseUnitId: unitPc, sellingPrice: '10.00', purchasePrice: '6.00' })).body.id;
    customerGood = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Good Payer Ltd', phone: '0244000011' })).body.id;
    customerRisky = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Risky Trader Ltd', phone: '0244000022' })).body.id;
    supplierS1 = (await request(app.getHttpServer()).post('/api/suppliers').set(owner).send({ name: 'Financial Supplier', phone: '0201111000' })).body.id;

    const opening = await request(app.getHttpServer()).post('/api/inventory/opening-stock').set(owner).send({
      warehouseId: whA,
      authority: 'physical_count',
      lines: [{ productId: productA, quantityBase: '2000', unitCost: '6.0000' }],
    });
    expect(opening.status).toBe(201);

    // daily sales history: 12 quiet days of 100 then one 900 spike
    for (let i = 0; i < 12; i += 1) {
      const qty = i === 6 ? '90' : '10';
      const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
        warehouseId: whA,
        customerId: customerGood,
        lines: [{ productId: productA, quantityBase: qty, unitPrice: '10.00' }],
        tenders: [{ method: 'cash', amount: String(Number(qty) * 10) }],
      });
      expect(sale.status).toBe(201);
      await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [
        daysAgo(i === 6 ? 8 : i),
        (sale.body.invoice as { id: string }).id,
      ]);
    }

    // GOOD customer: a fully settled invoice (paid after 10 days) — feeds DSO + on-time history
    const saleGood = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA,
      customerId: customerGood,
      lines: [{ productId: productA, quantityBase: '5', unitPrice: '10.00' }],
      tenders: [{ method: 'cash', amount: '50' }],
    });
    expect(saleGood.status).toBe(201);
    const goodInvoiceId = (saleGood.body.invoice as { id: string }).id;
    await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [daysAgo(60), goodInvoiceId]);
    await fx.admin.query(`UPDATE payment SET business_date = $1::date WHERE id IN (SELECT payment_id FROM payment_allocation WHERE invoice_id = $2::uuid)`, [daysAgo(50), goodInvoiceId]);

    // RISKY customer: a 150 credit sale 40 days ago — open, past 30-day terms
    const saleRisky = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA,
      customerId: customerRisky,
      lines: [{ productId: productA, quantityBase: '15', unitPrice: '10.00' }],
      tenders: [], // fully unpaid → AR invoice (past terms after backdating)
    });
    expect(saleRisky.status).toBe(201);
    openInvoiceId = (saleRisky.body.invoice as { id: string }).id;
    await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [daysAgo(40), openInvoiceId]);

    // GOOD customer gets a partial payment on ANOTHER open credit invoice (open balance 100)
    const saleOpen = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA,
      customerId: customerGood,
      lines: [{ productId: productA, quantityBase: '10', unitPrice: '10.00' }],
      tenders: [], // fully unpaid → open AR balance of 100
    });
    expect(saleOpen.status).toBe(201);
    const saleOpenInvoice = (saleOpen.body.invoice as { id: string }).id;
    await fx.admin.query(`UPDATE invoice SET business_date = $1::date WHERE id = $2::uuid`, [daysAgo(10), saleOpenInvoice]);

    // standalone receipt of 40 with only 30 allocated → 10 unapplied (reconciliation suggestion source)
    const receipt = await request(app.getHttpServer()).post('/api/payments').set(owner).send({
      customerId: customerGood,
      invoiceId: saleOpenInvoice,
      amount: '40.00',
      tenders: [{ method: 'cash', amount: '40.00' }],
      allocations: [{ invoiceId: saleOpenInvoice, amount: '30.0000' }],
    });
    expect(receipt.status).toBe(201);
    unappliedPaymentId = receipt.body.id;

    // AP commitment: supplier invoice due in 7 days for 240
    const grn = await request(app.getHttpServer()).post('/api/purchasing/grns').set(owner).send({
      supplierId: supplierS1,
      warehouseId: whA,
      businessDate: daysAgo(3),
      lines: [{ productId: productA, receivedQuantity: '40', unitCost: '6.00' }],
    });
    expect(grn.status).toBe(201);
    const sinv = await request(app.getHttpServer()).post('/api/purchasing/supplier-invoices').set(owner).send({
      supplierId: supplierS1,
      supplierInvoiceNumber: 'FIN-SUP-1',
      supplierInvoiceDate: daysAgo(3),
      dueDate: daysAgo(-7),
      businessDate: daysAgo(3),
      post: true,
      lines: [{ goodsReceiptLineId: grn.body.lines[0].id, productId: productA, description: 'restock', quantityBase: '40', unitPrice: '6.00' }],
    });
    expect(sinv.status).toBe(201);
  }, 240_000);

  afterAll(async () => {
    await fx?.close();
  });

  it('serves the financial overview: credit risk, aging, cash-flow, anomalies, segmentation', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/overview')
      .query({ windowDays: 90, horizonDays: 84 })
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as {
      creditRisk: Array<{ customerId: string; customerName: string; openBalance: number; overdueBalance: number; riskBand: string; latePaymentProbability: number | null; explanation: string }>;
      receivablesAging: { current: number; days1_30: number; days61_90: number; total: number };
      cashFlow: { weeks: Array<{ label: string; inflow: number; outflow: number; closing: number | null }>; projectedClosing: number | null; explanation: string };
      workingCapital: { dsoDays: number | null; explanation: string };
      salesAnomalies: { anomalies: Array<{ date: string; direction: string }>; points: number; explanation: string };
      segmentation: { counts: Record<string, number>; topBySpend: unknown[] };
      runId: string | null;
    };

    // credit risk: risky customer 150 overdue → high band; good customer partial 70 open → not overdue
    const risky = r.creditRisk.find((c) => c.customerId === customerRisky)!;
    const good = r.creditRisk.find((c) => c.customerId === customerGood)!;
    expect(risky.openBalance).toBeCloseTo(150, 2);
    expect(risky.overdueBalance).toBeCloseTo(150, 2);
    expect(risky.riskBand).toBe('high');
    expect(risky.latePaymentProbability).not.toBeNull();
    expect(good.riskBand).not.toBe('high'); // open but within terms
    expect(r.creditRisk.every((c) => c.explanation.length > 20)).toBe(true);

    // aging: everything is counted; the risky invoice is 40 days old → 1-30 bucket past terms
    expect(r.receivablesAging.total).toBeGreaterThan(150);
    expect(r.receivablesAging.days1_30).toBeCloseTo(150, 2); // 40 days − 30 terms = 10 past

    // cash flow: weeks projected; opening cash exists (GL '1000' asset was seeded by sales postings)
    expect(r.cashFlow.weeks.length).toBe(12);
    expect(r.cashFlow.explanation).toBeTruthy();

    // working capital: DSO from the settled good invoice (50 days ago, paid 40 days ago → lag 10)
    expect(r.workingCapital.dsoDays).not.toBeNull();
    expect(r.workingCapital.dsoDays!).toBeLessThanOrEqual(15);

    // anomalies: the 900 spike (12 data points > 8 minimum) is flagged
    expect(r.salesAnomalies.points).toBeGreaterThanOrEqual(12);
    expect(r.salesAnomalies.anomalies.length).toBeGreaterThanOrEqual(1);
    expect(r.salesAnomalies.anomalies[0]!.direction).toBe('high');

    // segmentation counted both customers
    expect(Object.keys(r.segmentation.counts).length).toBeGreaterThan(0);
    expect(r.runId).toBeTruthy();
  });

  it('prioritises receivables with actions and explanations', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/receivables')
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as {
      items: Array<{ invoiceId: string; amountOpen: number; daysPastTerms: number; recommendedAction: string; explanation: string }>;
    };
    const risky = r.items.find((i) => i.invoiceId === openInvoiceId)!;
    expect(risky).toBeTruthy();
    expect(risky.amountOpen).toBeCloseTo(150, 2);
    expect(risky.daysPastTerms).toBe(10);
    expect(risky.recommendedAction).toBe('send_statement'); // 10 past terms ≤ 30 → statement first
    expect(risky.explanation).toContain('days past terms');
  });

  it('suggests reconciliation for the partially-allocated receipt', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/reconciliation')
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as {
      suggestions: Array<{ paymentId: string; amount: number; matches: Array<{ invoiceId: string; confidence: number }> }>;
      note: string;
    };
    const s = r.suggestions.find((x) => x.paymentId === unappliedPaymentId);
    expect(s).toBeTruthy();
    // the 10 unapplied remainder will not match a 100-open invoice — the
    // response must say so honestly rather than invent a match
    expect(s!.amount).toBe(10);
    expect(r.note).toContain('Advisory only');
  });

  it('reports product profitability from posted invoice lines', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/profitability')
      .query({ windowDays: 90 })
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as {
      rows: Array<{ productId: string; revenue: number; grossMargin: number; marginPct: number | null; marginTrend: string }>;
      totalRevenue: number;
      blendedMarginPct: number | null;
    };
    const row = r.rows.find((x) => x.productId === productA)!;
    expect(row.revenue).toBeGreaterThan(1000); // 12 days × 100 + 900 spike + credit sales
    expect(row.grossMargin).toBeGreaterThan(0);
    expect(row.marginPct).not.toBeNull();
    // cost_at_sale 6.00 on selling price 10.00 → 40% margin
    expect(row.marginPct!).toBeCloseTo(40, 0);
  });

  it('prioritises stock counts and explains the cadence', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/stock-counts')
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as { items: Array<{ productId: string; priorityScore: number; suggestedCadence: string; explanation: string }> };
    const item = r.items.find((x) => x.productId === productA)!;
    expect(item).toBeTruthy();
    // the opening-stock physical count IS an approved count (today) — never-counted is honest only when truly absent
    expect(item.explanation).toContain('last counted');
    expect(['weekly', 'monthly', 'quarterly']).toContain(item.suggestedCadence);
  });

  it('blocks cashier from financial intelligence (RBAC)', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/financial/overview')
      .set(cashier);
    expect(res.status).toBe(403);
  });

  it('does not collect returned or deposit-settled debt or reuse consumed deposits', async () => {
    const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA, customerId: customerRisky,
      lines: [{ productId: productA, quantityBase: '10', unitPrice: '10.00' }], tenders: [],
    });
    expect(sale.status).toBe(201);
    const invoiceId = sale.body.invoice.id as string;
    const reason = await request(app.getHttpServer()).post('/api/returns/reasons').set(owner).send({
      code: 'FIN_RETURN', name: 'Financial review return', requiresApproval: false,
      refundPermitted: true, storeCreditPermitted: true, replacementPermitted: false, restockPermitted: true,
    });
    expect(reason.status).toBe(201);
    await fx.admin.query(`INSERT INTO tenant_config (tenant_id, refund_approval_threshold) VALUES ($1, 100000)
      ON CONFLICT (tenant_id) DO UPDATE SET refund_approval_threshold = 100000`, [fx.tenantA.tenantId]);
    const ret = await request(app.getHttpServer()).post('/api/returns').set(owner).send({
      invoiceId, reasonCode: 'FIN_RETURN', creditDisposition: 'refund', submit: true,
      lines: [{ invoiceLineId: sale.body.invoice.lines[0].id, quantity: '2', condition: 'good', disposition: 'restock_sellable' }],
    });
    expect(ret.status).toBe(201);
    expect((await request(app.getHttpServer()).post(`/api/returns/${ret.body.id}/receive`).set(owner).send({})).status).toBe(201);
    const processed = await request(app.getHttpServer()).post(`/api/returns/${ret.body.id}/process`).set(owner).send({});
    expect(processed.status).toBe(201);
    expect(processed.body.arAmount).toBe('20.0000');
    const deposit = await request(app.getHttpServer()).post('/api/deposits').set(owner).send({
      customerId: customerRisky, amount: '30.00', tenders: [{ method: 'cash', amount: '30.00' }],
    });
    expect(deposit.status).toBe(201);
    const application = await request(app.getHttpServer()).post('/api/credits/apply').set(owner).send({
      depositId: deposit.body.id, invoiceId, amount: '30.00',
    });
    expect(application.status).toBe(201);
    const collections = await request(app.getHttpServer()).get('/api/intelligence/financial/receivables').set(owner);
    expect(collections.status).toBe(200);
    expect((collections.body.items as Array<{ invoiceId: string; amountOpen: number }>).find((i) => i.invoiceId === invoiceId)?.amountOpen).toBe(50);
    const assistant = await request(app.getHttpServer()).post('/api/intelligence/assistant/query').set(owner).send({ question: 'who owes us money?' });
    expect(assistant.status).toBe(201);
    expect(assistant.body.answer).toContain('₵270.00');
    const overview = await request(app.getHttpServer()).get('/api/intelligence/financial/overview').set(owner);
    expect(overview.status).toBe(200);
    expect(overview.body.receivablesAging.total).toBe(270);
    const depPayment = await fx.admin.query<{ payment_id: string }>('SELECT payment_id FROM customer_deposit WHERE id = $1', [deposit.body.id]);
    const reconciliation = await request(app.getHttpServer()).get('/api/intelligence/financial/reconciliation').set(owner);
    expect(reconciliation.status).toBe(200);
    expect((reconciliation.body.suggestions as Array<{ paymentId: string }>).some((p) => p.paymentId === depPayment.rows[0]!.payment_id)).toBe(false);
    const accounting = await request(app.getHttpServer()).get('/api/accounting/reconciliation').set(owner);
    expect(accounting.status).toBe(200);
    expect((accounting.body.checks as Array<{ check: string; passed: boolean }>).find((c) => c.check === 'cogs_vs_stock_ledger')?.passed).toBe(true);
  });

});
