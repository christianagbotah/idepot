import { describe, it, expect } from 'vitest';
import {
  ASSISTANT_INTENTS,
  classifyIntent,
  composeAnswer,
  parseInvoiceText,
  INTENT_PERMISSION,
} from './assistant.js';

describe('classifyIntent', () => {
  it('maps business questions to the fixed intent catalog', () => {
    expect(classifyIntent('How much revenue did we make this month?').intent).toBe('sales_summary');
    expect(classifyIntent('top 3 products this quarter').intent).toBe('top_products');
    expect(classifyIntent('which items are running low?').intent).toBe('low_stock');
    expect(classifyIntent('will we run out of stock soon?').intent).toBe('stockout_risk');
    expect(classifyIntent('who owes us money?').intent).toBe('customer_debts');
    expect(classifyIntent('how reliable are our suppliers?').intent).toBe('supplier_performance');
    expect(classifyIntent('what is our cash position?').intent).toBe('cash_position');
    expect(classifyIntent('most profitable products last 30 days').intent).toBe('profitability');
    expect(classifyIntent('any alerts?').intent).toBe('alerts_summary');
    expect(classifyIntent('help').intent).toBe('help');
  });

  it('parses explicit windows and top-N limits into bounded params', () => {
    const c = classifyIntent('top 10 products in the last 200 days');
    expect(c.intent).toBe('top_products');
    expect(c.windowDays).toBe(200);
    expect(c.limit).toBe(10);
  });

  it('caps window and limit to safe bounds', () => {
    const c = classifyIntent('sales for the last 99999 days top 500');
    expect(c.intent).toBe('sales_summary');
    expect(c.windowDays).toBe(365);
    expect(c.limit).toBe(10);
  });

  it('extracts a quoted product search as a bound parameter only', () => {
    const c = classifyIntent('stock level for product "Rice 5kg"');
    expect(c.intent).toBe('low_stock');
    expect(c.productSearch).toBe('Rice 5kg');
  });

  it('stays honest on unrecognized or over-long input', () => {
    expect(classifyIntent('what is the meaning of life').intent).toBe('unknown');
    expect(classifyIntent('').intent).toBe('unknown');
    expect(classifyIntent('x'.repeat(501)).intent).toBe('unknown');
  });

  it('every data intent declares the permission it requires', () => {
    for (const intent of ASSISTANT_INTENTS) {
      if (intent === 'unknown' || intent === 'help' || intent === 'invoice_extraction_help') continue;
      expect(INTENT_PERMISSION[intent as keyof typeof INTENT_PERMISSION]).toBeTruthy();
    }
  });
});

describe('composeAnswer', () => {
  it('composes sales answers with comparison against the previous window', () => {
    const a = composeAnswer('sales_summary', {
      windowDays: 30,
      revenue: 12000,
      invoiceCount: 40,
      averageInvoice: 300,
      previousWindowRevenue: 10000,
    });
    expect(a).toContain('₵12,000.00');
    expect(a).toContain('40 posted invoice');
    expect(a).toContain('+20.0%');
  });

  it('answers debts with per-customer balances', () => {
    const a = composeAnswer('customer_debts', {
      total: 1000,
      customers: [{ customerName: 'Ama', openBalance: 600, overdueBalance: 200 }],
    });
    expect(a).toContain('₵1,000.00');
    expect(a).toContain('Ama');
    expect(a).toContain('₵200.00 past terms');
  });

  it('refuses to invent data when lists are empty', () => {
    expect(composeAnswer('top_products', { windowDays: 30, products: [] })).toContain('No posted sales');
    expect(composeAnswer('customer_debts', { total: 0, customers: [] })).toContain('fully settled');
    expect(composeAnswer('cash_position', { cashBalance: null, projectedClosing: null, lowCashDate: null, horizonWeeks: 8 })).toContain('not available');
  });

  it('help explains the fixed capability list and the no-SQL guarantee', () => {
    const a = composeAnswer('help', {});
    expect(a).toContain('supplier performance');
    expect(a).toContain('never write to the ledger');
  });

  it('unknown questions get capabilities instead of guesses', () => {
    expect(composeAnswer('unknown', {})).toContain("didn't recognize");
  });
});

describe('parseInvoiceText', () => {
  it('extracts supplier, invoice number, date and line items', () => {
    const draft = parseInvoiceText(
      [
        'MELCOM SUPPLIES LTD',
        '12 Ring Road East, Accra',
        'Invoice No: MCL-2026-0441',
        'Date: 15/11/2026',
        '',
        '10 x Rice 5kg               85.00   850.00',
        '20 x Cooking Oil 1L         32.50   650.00',
        'Grand Total: 1,500.00',
      ].join('\n'),
    );
    expect(draft.supplierHint).toBe('MELCOM SUPPLIES LTD');
    expect(draft.invoiceNumber).toBe('MCL-2026-0441');
    expect(draft.invoiceDate).toBe('2026-11-15');
    expect(draft.totalHint).toBe(1500);
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]).toMatchObject({ description: 'Rice 5kg', quantity: 10, unitPrice: 85, lineTotal: 850 });
    expect(draft.warnings).toHaveLength(0);
  });

  it('warns when qty × price disagrees with the stated line total', () => {
    const draft = parseInvoiceText('ACME\nInvoice No: A-1\n3 x Sugar 2kg 10.00 999.00');
    expect(draft.lines).toHaveLength(1);
    expect(draft.warnings.some((w) => w.includes('verify manually'))).toBe(true);
  });

  it('is honest when nothing parseable is present', () => {
    const draft = parseInvoiceText('hello world, this is not an invoice');
    expect(draft.lines).toHaveLength(0);
    expect(draft.warnings.some((w) => w.includes('enter items manually'))).toBe(true);
    expect(draft.invoiceNumber).toBeNull();
  });

  it('never produces a posting — the result is a review draft', () => {
    const draft = parseInvoiceText('SUPPLIER\nInvoice No: X-9\n2 x Item 5.00 10.00');
    // the draft carries no authorization, no tenant write, no workflow state
    expect(draft).not.toHaveProperty('status');
    expect(draft).not.toHaveProperty('approved');
  });
});
