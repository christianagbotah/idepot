/**
 * Phase 7e conversational assistant E2E — Directive 010 Priority 4.
 *
 * Verifies against REAL tenant data:
 *  - fixed-intent answering (sales, debts, capabilities, unknown)
 *  - the security model: user text never becomes SQL (deterministic
 *    answers), usage limits, RBAC at the endpoint, no write path
 *  - invoice extraction → REVIEW DRAFT (text parsing works with no
 *    provider configured; image input is refused, not faked)
 *  - the daily briefing endpoint
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { ApiFixture } from './helpers.js';
import { createApiFixture } from './helpers.js';

describe('phase 7e assistant: fixed intents, usage limits, no write path', () => {
  let fx: ApiFixture;
  let app: INestApplication;
  let owner: Record<string, string>;
  let cashier: Record<string, string>;
  let whA = '';
  let unitPc = '';
  let productA = '';
  let customerC1 = '';

  beforeAll(async () => {
    fx = await createApiFixture();
    app = fx.app;
    owner = { Authorization: `Bearer ${fx.tenantA.users.owner!.token!}` };
    cashier = { Authorization: `Bearer ${fx.tenantA.users.cashier!.token!}` };

    whA = (await request(app.getHttpServer()).post('/api/warehouses').set(owner).send({ code: 'AST-WHA', name: 'Assistant WH' })).body.id;
    unitPc = (await request(app.getHttpServer()).post('/api/units').set(owner).send({ code: 'PCS', name: 'Pieces' })).body.id;
    productA = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'AST-A', name: 'Assistant Product', baseUnitId: unitPc, sellingPrice: '10.00', purchasePrice: '6.00' })).body.id;
    customerC1 = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Assistant Customer', phone: '0244000055' })).body.id;

    const opening = await request(app.getHttpServer()).post('/api/inventory/opening-stock').set(owner).send({
      warehouseId: whA,
      authority: 'physical_count',
      lines: [{ productId: productA, quantityBase: '500', unitCost: '6.0000' }],
    });
    expect(opening.status).toBe(201);

    // a 100 sale today, fully paid (cash) — feeds sales/debts/briefing
    const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA,
      customerId: customerC1,
      lines: [{ productId: productA, quantityBase: '10', unitPrice: '10.00' }],
      tenders: [{ method: 'cash', amount: '100' }],
    });
    expect(sale.status).toBe(201);
    // an open 50 credit invoice — feeds customer_debts
    const openSale = await request(app.getHttpServer()).post('/api/sales/commit').set(owner).send({
      warehouseId: whA,
      customerId: customerC1,
      lines: [{ productId: productA, quantityBase: '5', unitPrice: '10.00' }],
      tenders: [],
    });
    expect(openSale.status).toBe(201);
  }, 240_000);

  afterAll(async () => {
    await fx?.close();
  });

  it('describes its fixed capabilities, provider state and usage limits', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/assistant/capabilities')
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as {
      intents: Array<{ intent: string; permission: string | null; example: string }>;
      provider: { id: string; configured: boolean };
      limits: { perMinute: number; perDay: number };
    };
    expect(r.intents.length).toBeGreaterThanOrEqual(10);
    expect(r.provider.configured).toBe(false); // no IDEPOT_AI_API_KEY in tests
    expect(r.limits.perMinute).toBeGreaterThan(0);
    expect(r.limits.perDay).toBeGreaterThan(r.limits.perMinute);
  });

  it('answers a sales question from real posted data with evidence', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/query')
      .set(owner)
      .send({ question: 'how much revenue did we make today?' });
    expect(res.status).toBe(201);
    const r = res.body as {
      intent: string;
      answer: string;
      evidence: { intent: string; permissionRequired: string | null; provider: string; rowsUsed: number; params: Record<string, unknown> };
      runId: string | null;
    };
    expect(r.intent).toBe('sales_summary');
    // today's posted revenue = the 100 cash sale + the 50 open (tenderless)
    // invoice committed today — posted invoice totals ARE the revenue base
    expect(r.answer).toContain('₵150.00');
    expect(r.evidence.permissionRequired).toBe('sales:read');
    expect(r.evidence.provider).toBe('deterministic'); // no provider configured
    expect(r.runId).toBeTruthy(); // telemetry recorded
  });

  it('answers customer debt questions with real balances', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/query')
      .set(owner)
      .send({ question: 'who owes us money?' });
    expect(res.status).toBe(201);
    const r = res.body as { intent: string; answer: string };
    expect(r.intent).toBe('customer_debts');
    expect(r.answer).toContain('Assistant Customer');
    expect(r.answer).toContain('₵50.00'); // the open credit invoice
  });

  it('explains capabilities instead of guessing on unknown questions', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/query')
      .set(owner)
      .send({ question: 'what is the airspeed velocity of an unladen swallow?' });
    expect(res.status).toBe(201);
    const r = res.body as { intent: string; answer: string };
    expect(r.intent).toBe('unknown');
    expect(r.answer).toContain("didn't recognize");
  });

  it('extracts a supplier invoice DRAFT from pasted text (no provider needed)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/extract-invoice')
      .set(owner)
      .send({
        text: [
          'MELCOM SUPPLIES LTD',
          'Invoice No: MCL-77',
          'Date: 15/11/2026',
          '10 x Rice 5kg 85.00 850.00',
          'Grand Total: 850.00',
        ].join('\n'),
      });
    expect(res.status).toBe(201);
    const r = res.body as {
      draft: { supplierHint: string | null; invoiceNumber: string | null; lines: Array<{ description: string; quantity: number; unitPrice: number }>; warnings: string[] };
      source: string;
    };
    expect(r.source).toBe('text');
    expect(r.draft.supplierHint).toBe('MELCOM SUPPLIES LTD');
    expect(r.draft.invoiceNumber).toBe('MCL-77');
    expect(r.draft.lines[0]).toMatchObject({ description: 'Rice 5kg', quantity: 10, unitPrice: 85 });
  });

  it('refuses image extraction without a configured provider instead of faking it', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/extract-invoice')
      .set(owner)
      .send({ imageBase64: 'aGVsbG8=' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('No OCR/AI provider is configured');
  });

  it('serves the daily management briefing from real data', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/intelligence/assistant/briefing')
      .set(owner);
    expect(res.status).toBe(200);
    const r = res.body as { briefing: string; generatedAt: string };
    expect(r.briefing).toContain('Sales yesterday');
    expect(r.briefing).toContain('Receivables');
    expect(r.briefing).toContain('₵50.00'); // open credit invoice
  });

  it('enforces the per-minute usage limit honestly', async () => {
    let refused = false;
    for (let i = 0; i < 25; i += 1) {
      const res = await request(app.getHttpServer())
        .post('/api/intelligence/assistant/query')
        .set(owner)
        .send({ question: 'help' });
      expect([200, 201]).toContain(res.status);
      const r = res.body as { answer: string };
      if (r.answer.startsWith('Refused:')) {
        refused = true;
        expect(r.answer).toContain('rate limit');
        break;
      }
    }
    expect(refused).toBe(true);
  });

  it('blocks cashier from the assistant entirely (RBAC)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/intelligence/assistant/query')
      .set(cashier)
      .send({ question: 'sales today' });
    expect(res.status).toBe(403);
  });

  it('leaves NO write footprint: no financial documents created by asking', async () => {
    const invoiceCount = await fx.admin.query(
      `SELECT COUNT(*)::int AS n FROM invoice WHERE tenant_id = $1`,
      [fx.tenantA.tenantId],
    );
    // exactly the 2 documents from setup — the assistant created none
    expect(invoiceCount.rows[0].n).toBe(2);
    const poCount = await fx.admin.query(
      `SELECT COUNT(*)::int AS n FROM purchase_order WHERE tenant_id = $1`,
      [fx.tenantA.tenantId],
    );
    expect(poCount.rows[0].n).toBe(0);
  });
});
