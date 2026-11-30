/**
 * Print endpoints E2E — Directive 009 Priority 3.
 *
 * Verifies the end-to-end document printing chain against REAL posted
 * documents:
 *  1. every applicable kind serves its print payload from the SAME
 *     authoritative service the operational detail endpoints use;
 *  2. printed money equals the posting engine's figures (financial
 *     consistency) — the print path never recomputes;
 *  3. product-name enrichment works (quotation/PO lines carry ids);
 *  4. reprint detection + audit evidence (document.print →
 *     document.reprint with previous-print attribution);
 *  5. per-kind authorization (the document's own domain permission);
 *  6. unknown kinds are rejected.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { ApiFixture } from './helpers.js';
import { createApiFixture } from './helpers.js';

describe('print endpoints: authoritative payloads, reprint audit, per-kind authorization', () => {
  let fx: ApiFixture;
  let app: INestApplication;
  let owner: Record<string, string>;
  let manager: Record<string, string>;
  let cashier: Record<string, string>;

  let whA = '';
  let unitPc = '';
  let productA = '';
  let productB = '';
  let customerC1 = '';
  let supplierS1 = '';
  let invoiceId = '';
  let quotationId = '';
  let poId = '';

  const TODAY = new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    fx = await createApiFixture();
    app = fx.app;
    owner = { Authorization: `Bearer ${fx.tenantA.users.owner!.token!}` };
    manager = { Authorization: `Bearer ${fx.tenantA.users.manager!.token!}` };
    cashier = { Authorization: `Bearer ${fx.tenantA.users.cashier!.token!}` };

    whA = (await request(app.getHttpServer()).post('/api/warehouses').set(owner).send({ code: 'PR-WHA', name: 'Print WH A' })).body.id;
    unitPc = (await request(app.getHttpServer()).post('/api/units').set(owner).send({ code: 'PCS', name: 'Pieces' })).body.id;
    productA = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'PR-A', name: 'Print Product A with an intentionally quite long descriptive name', baseUnitId: unitPc, sellingPrice: '50.00', purchasePrice: '30.00' })).body.id;
    productB = (await request(app.getHttpServer()).post('/api/products').set(owner).send({ code: 'PR-B', name: 'Print Product B', baseUnitId: unitPc, sellingPrice: '20.00', purchasePrice: '12.00' })).body.id;
    customerC1 = (await request(app.getHttpServer()).post('/api/customers').set(owner).send({ name: 'Print Customer One', phone: '0244000001' })).body.id;
    supplierS1 = (await request(app.getHttpServer()).post('/api/suppliers').set(owner).send({ name: 'Print Supplier One', phone: '0201111111' })).body.id;

    const opening = await request(app.getHttpServer()).post('/api/inventory/opening-stock').set(owner).send({
      warehouseId: whA,
      authority: 'physical_count',
      lines: [
        { productId: productA, quantityBase: '1000', unitCost: '30.0000' },
        { productId: productB, quantityBase: '1000', unitCost: '12.0000' },
      ],
    });
    expect(opening.status).toBe(201);

    // real posted invoice: 3×50 + 2×20 = 190; − 10 discount = 180
    const sale = await request(app.getHttpServer()).post('/api/sales/commit').set(manager).send({
      warehouseId: whA,
      customerId: customerC1,
      lines: [
        { productId: productA, quantityBase: '3', unitPrice: '50.00' },
        { productId: productB, quantityBase: '2', unitPrice: '20.00' },
      ],
      orderDiscount: '10.00',
      discountOverride: { reason: 'print e2e discount evidence' },
      tenders: [{ method: 'cash', amount: '200.00' }],
    });
    expect(sale.status).toBe(201);
    invoiceId = (sale.body.invoice as { id: string }).id;
    expect((sale.body.invoice as { total: string }).total).toBe('180.0000');

    // real issued quotation
    const quotation = await request(app.getHttpServer()).post('/api/quotations').set(manager).send({
      warehouseId: whA,
      customerId: customerC1,
      validUntil: '2099-12-31',
      lines: [{ productId: productA, quantityBase: '4', unitPrice: '50.00' }],
    });
    expect(quotation.status).toBe(201);
    quotationId = (quotation.body as { id: string }).id;

    // real PO (submitted)
    const po = await request(app.getHttpServer()).post('/api/purchasing/purchase-orders').set(manager).send({
      supplierId: supplierS1,
      warehouseId: whA,
      expectedDate: TODAY,
      lines: [
        { productId: productA, orderedQuantity: '100', unitPrice: '30.00' },
        { productId: productB, orderedQuantity: '50', unitPrice: '12.00' },
      ],
      submit: true,
    });
    expect(po.status).toBe(201);
    poId = (po.body as { id: string }).id;
  }, 180_000);

  afterAll(async () => {
    await fx?.close();
  });

  it('A4 invoice payload carries the posting engine\'s exact figures', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/invoice/${invoiceId}`).set(owner);
    expect(res.status).toBe(200);
    const body = res.body as { kind: string; format: string; reprint: boolean; model: { subtotal: string; orderDiscount: string; total: string; lines: Array<{ lineNet: string }> } };
    expect(body.kind).toBe('invoice');
    expect(body.format).toBe('a4');
    expect(body.reprint).toBe(false); // first print
    // financial consistency: the print payload IS the posted invoice
    expect(body.model.subtotal).toBe('190.0000');
    expect(body.model.orderDiscount).toBe('10.0000');
    expect(body.model.total).toBe('180.0000');
    const lineSum = body.model.lines.reduce((acc, l) => acc + Number(l.lineNet), 0);
    expect(lineSum.toFixed(4)).toBe('190.0000');
  });

  it('second print of the same invoice is flagged REPRINT with audit evidence', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/invoice/${invoiceId}`).set(owner);
    expect(res.status).toBe(200);
    const body = res.body as { reprint: boolean; reprintEvidence: { previousPrints: number; lastPrintedBy: string | null } | null };
    expect(body.reprint).toBe(true);
    expect(body.reprintEvidence?.previousPrints).toBe(1);
    expect(body.reprintEvidence?.lastPrintedBy).toBeTruthy();
  });

  it('thermal receipt payload matches the same authoritative source', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/receipt/${invoiceId}`).set(owner);
    expect(res.status).toBe(200);
    const body = res.body as { kind: string; format: string; reprint: boolean; model: { total: string; kind: string } };
    expect(body.format).toBe('thermal');
    expect(body.model.total).toBe('180.0000');
  });

  it('quotation and proforma payloads enrich product names and keep server totals', async () => {
    for (const kind of ['quotation', 'proforma']) {
      const res = await request(app.getHttpServer()).get(`/api/print/${kind}/${quotationId}`).set(owner);
      expect(res.status).toBe(200);
      const body = res.body as { model: { quotation: { total: string; lines: Array<{ productId: string }> }; productNames?: Record<string, string> } };
      expect(body.model.quotation.total).toBe('200.0000'); // 4×50 server figure
      expect(body.model.productNames?.[productA]).toContain('Print Product A');
    }
  });

  it('purchase order payload uses domain-computed line nets (3000 + 600 = 3600)', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/purchase-order/${poId}`).set(owner);
    expect(res.status).toBe(200);
    const body = res.body as { model: { lineNetById: Record<string, string>; total: string } };
    const nets = Object.values(body.model.lineNetById);
    expect(nets.map((n) => Number(n)).reduce((a, b) => a + b, 0).toFixed(4)).toBe('3600.0000');
    expect(body.model.total).toBe('3600.0000');
  });

  it('product label payload is a thermal model with the cedi selling price', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/product-label/${productB}`).set(owner);
    expect(res.status).toBe(200);
    const body = res.body as { format: string; model: { productCode: string; price: string } };
    expect(body.format).toBe('thermal');
    expect(body.model.productCode).toBe('PR-B');
    // the AUTHORITATIVE 4dp server figure — cedi display formatting happens
    // in the template layer (templates never round or recompute)
    expect(body.model.price).toBe('20.0000');
  });

  it('per-kind authorization: cashier (no purchasing:read) cannot print a PO', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/purchase-order/${poId}`).set(cashier);
    expect(res.status).toBe(403);
  });

  it('unknown print kinds are rejected', async () => {
    const res = await request(app.getHttpServer()).get(`/api/print/wedding-card/${invoiceId}`).set(owner);
    expect(res.status).toBe(404);
  });
});
