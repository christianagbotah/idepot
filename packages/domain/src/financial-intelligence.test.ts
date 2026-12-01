import { describe, it, expect } from 'vitest';
import {
  cashFlowForecast,
  creditRiskAssessment,
  detectAnomalies,
  prioritizeReceivables,
  profitabilityIntelligence,
  segmentCustomers,
  stockCountPriority,
  suggestReconciliation,
  workingCapitalMetrics,
  type CreditRiskCustomer,
  type ReceivableItem,
  type UnmatchedPayment,
  type OpenInvoiceCandidate,
} from './financial-intelligence.js';

function creditCustomer(overrides: Partial<CreditRiskCustomer> = {}): CreditRiskCustomer {
  return {
    customerId: 'c1',
    termsDays: 30,
    openBalance: 1000,
    openInvoices: [{ invoiceId: 'i1', amountOpen: 1000, daysOutstanding: 20 }],
    paymentLagsDays: [10, 20, 25],
    sales90d: 9000,
    ...overrides,
  };
}

describe('creditRiskAssessment', () => {
  it('scores a good payer low and explains the evidence', () => {
    const r = creditRiskAssessment(creditCustomer({}));
    expect(r.onTimeRate).toBe(1);
    expect(r.overdueBalance).toBe(0);
    expect(r.riskBand).toBe('low');
    expect(r.latePaymentProbability).not.toBeNull();
    expect(r.explanation).toContain('100% paid within 30 days');
  });

  it('scores a chronically late, overdrawn customer high', () => {
    const r = creditRiskAssessment(creditCustomer({
      paymentLagsDays: [45, 60, 75],
      openInvoices: [
        { invoiceId: 'i1', amountOpen: 600, daysOutstanding: 90 },
        { invoiceId: 'i2', amountOpen: 400, daysOutstanding: 75 },
      ],
    }));
    expect(r.overdueBalance).toBe(1000);
    expect(r.overdueInvoiceCount).toBe(2);
    expect(r.onTimeRate).toBe(0);
    expect(r.riskBand).toBe('high');
    expect(r.riskScore).toBeGreaterThan(60);
  });

  it('is honest when there is no evidence at all', () => {
    const r = creditRiskAssessment(creditCustomer({
      openInvoices: [],
      openBalance: 0,
      paymentLagsDays: [],
      sales90d: 0,
    }));
    expect(r.riskBand).toBe('insufficient');
    expect(r.latePaymentProbability).toBeNull();
  });

  it('caps exposure intensity so one big order does not force a high band', () => {
    const r = creditRiskAssessment(creditCustomer({
      openInvoices: [{ invoiceId: 'i1', amountOpen: 50000, daysOutstanding: 5 }],
      openBalance: 50000,
    }));
    // exposure intensity capped at 1; payment history on-time and not overdue:
    // risk = 0.4×0 + 0.35×0 + 0.25×1 = 25 → 'low' band (< 30)
    expect(r.riskBand).toBe('low');
    expect(r.riskScore).toBeCloseTo(25, 1);
  });
});

describe('prioritizeReceivables', () => {
  const items: ReceivableItem[] = [
    { invoiceId: 'a', customerId: 'c1', customerName: 'Big', amountOpen: 5000, daysPastTerms: 10, customerRiskBand: 'medium' },
    { invoiceId: 'b', customerId: 'c2', customerName: 'Old', amountOpen: 800, daysPastTerms: 95, customerRiskBand: 'high' },
    { invoiceId: 'c', customerId: 'c3', customerName: 'Current', amountOpen: 300, daysPastTerms: 0, customerRiskBand: 'low' },
  ];

  it('ranks by exposure × severity × risk and attaches matching actions', () => {
    const ranked = prioritizeReceivables(items);
    // a = 5000 × 1.0 (10 days) × 1.15 (medium) = 5750
    // b = 800 × 2.5 (95 days) × 1.3 (high) = 2600
    expect(ranked[0]!.invoiceId).toBe('a');
    expect(ranked[0]!.recommendedAction).toBe('send_statement');
    expect(ranked[1]!.invoiceId).toBe('b');
    expect(ranked[1]!.recommendedAction).toBe('escalate_and_hold');
    expect(ranked[2]!.recommendedAction).toBe('send_statement');
    expect(ranked[1]!.explanation).toContain('2.5');
  });
});

describe('cashFlowForecast', () => {
  const today = '2026-11-30';

  it('projects weekly inflows and outflows and flags the buffer breach week', () => {
    const f = cashFlowForecast({
      today,
      horizonDays: 28,
      openingCash: 5000,
      safetyBuffer: 1000,
      inflows: [
        { date: '2026-11-30', amount: 2000, label: 'INV-1' },
        { date: '2026-12-10', amount: 1500, label: 'INV-2' },
      ],
      outflows: [
        { date: '2026-12-08', amount: 4000, label: 'AP-1' },
        { date: '2026-12-20', amount: 500, label: 'AP-2' },
      ],
    });
    expect(f.weeks).toHaveLength(4);
    expect(f.totalInflow).toBeCloseTo(3500, 6);
    expect(f.totalOutflow).toBeCloseTo(4500, 6);
    // W1: 5000+2000=7000; W2: +1500-4000=4500; W3: -500=4000; W4: flat 4000
    // (2026-11-30 is a Monday; W1 11-30..12-06, W2 12-07..13, W3 12-14..20, W4 12-21..27)
    expect(f.weeks[0]!.closing).toBeCloseTo(7000, 6);
    expect(f.weeks[1]!.closing).toBeCloseTo(4500, 6);
    expect(f.weeks[2]!.closing).toBeCloseTo(4000, 6); // 500 outflow lands 12-20 (W3)
    expect(f.weeks[3]!.closing).toBeCloseTo(4000, 6);
    expect(f.lowCashDate).toBeNull();
    expect(f.projectedClosing).toBeCloseTo(4000, 6);
  });

  it('warns when the projected balance dips below the safety buffer', () => {
    const f = cashFlowForecast({
      today,
      horizonDays: 14,
      openingCash: 3000,
      safetyBuffer: 2000,
      inflows: [],
      outflows: [{ date: '2026-12-03', amount: 2500, label: 'AP-1' }],
    });
    expect(f.lowCashDate).toBe('2026-11-30'); // W1 already closes at 500 < 2000
    expect(f.explanation).toContain('safety buffer');
  });

  it('reports flows honestly when no cash balance is available', () => {
    const f = cashFlowForecast({
      today,
      horizonDays: 7,
      openingCash: null,
      inflows: [{ date: today, amount: 100, label: 'x' }],
      outflows: [],
    });
    expect(f.weeks[0]!.closing).toBeNull();
    expect(f.projectedClosing).toBeNull();
    expect(f.lowCashDate).toBeNull();
    expect(f.explanation).toContain('no cash GL balance');
  });
});

describe('segmentCustomers', () => {
  it('assigns deterministic segments with explanations', () => {
    const rows = segmentCustomers([
      { customerId: '1', customerName: 'Gone', lastPurchaseDaysAgo: 200, invoiceCount: 9, spend: 100 },
      { customerId: '2', customerName: 'Slipping', lastPurchaseDaysAgo: 120, invoiceCount: 8, spend: 400 },
      { customerId: '3', customerName: 'Fresh', lastPurchaseDaysAgo: 5, invoiceCount: 1, spend: 50 },
      { customerId: '4', customerName: 'Regular', lastPurchaseDaysAgo: 10, invoiceCount: 9, spend: 900 },
      { customerId: '5', customerName: 'Mid', lastPurchaseDaysAgo: 15, invoiceCount: 4, spend: 300 },
      { customerId: '6', customerName: 'Never', lastPurchaseDaysAgo: null, invoiceCount: 0, spend: 0 },
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r.customerId, r]));
    expect(byId['1']!.segment).toBe('dormant');
    expect(byId['2']!.segment).toBe('at_risk');
    expect(byId['3']!.segment).toBe('new');
    expect(byId['4']!.segment).toBe('loyal');
    expect(byId['5']!.segment).toBe('active');
    expect(byId['6']!.segment).toBe('dormant');
    expect(byId['4']!.explanation).toContain('9 invoices');
  });
});

describe('workingCapitalMetrics', () => {
  it('computes the cash conversion cycle from real lags', () => {
    const m = workingCapitalMetrics({
      dsoDays: 25,
      dpoDays: 40,
      inventoryValue: 50000,
      cogs365: 200000,
    });
    expect(m.dioDays).toBeCloseTo((50000 / 200000) * 365, 4); // 91.25
    expect(m.cashConversionCycleDays).toBeCloseTo(25 + 91.25 - 40, 4);
    expect(m.explanation).toContain('cash conversion cycle');
  });

  it('reports what it cannot know', () => {
    const m = workingCapitalMetrics({ dsoDays: null, dpoDays: null, inventoryValue: 0, cogs365: 0 });
    expect(m.cashConversionCycleDays).toBeNull();
    expect(m.dioDays).toBeNull();
    expect(m.explanation).toContain('unknown');
  });
});

describe('detectAnomalies', () => {
  it('flags a 10× spike day as a high anomaly', () => {
    const points = Array.from({ length: 20 }, (_, i) => ({
      date: `2026-11-${String(i + 1).padStart(2, '0')}`,
      value: 100,
    }));
    points[15]!.value = 1000;
    const r = detectAnomalies(points, { metric: 'daily_sales' });
    expect(r.anomalies).toHaveLength(1);
    expect(r.anomalies[0]!.date).toBe('2026-11-16');
    expect(r.anomalies[0]!.direction).toBe('high');
    expect(Math.abs(r.anomalies[0]!.zScore)).toBeGreaterThan(3.5);
    expect(r.explanation).toContain('1 day(s) flagged');
  });

  it('refuses to fabricate anomalies from a short history', () => {
    const r = detectAnomalies(
      Array.from({ length: 5 }, (_, i) => ({ date: `2026-11-0${i + 1}`, value: 50 })),
    );
    expect(r.anomalies).toHaveLength(0);
    expect(r.explanation).toContain('at least 8');
  });

  it('catches a collapse (low direction) as well', () => {
    const points = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-11-${String(i + 1).padStart(2, '0')}`,
      value: 200,
    }));
    points[10]!.value = 0;
    const r = detectAnomalies(points);
    expect(r.anomalies[0]!.direction).toBe('low');
  });
});

describe('suggestReconciliation', () => {
  const payments: UnmatchedPayment[] = [
    { paymentId: 'p1', paymentCode: 'RCP-1', customerId: 'c1', amount: 450, businessDate: '2026-11-20' },
    { paymentId: 'p2', paymentCode: 'RCP-2', customerId: 'c2', amount: 999.99, businessDate: '2026-11-21' },
  ];
  const invoices: OpenInvoiceCandidate[] = [
    { invoiceId: 'i1', invoiceCode: 'INV-1', customerId: 'c1', amountOpen: 450, businessDate: '2026-11-01' },
    { invoiceId: 'i2', invoiceCode: 'INV-2', customerId: 'c1', amountOpen: 900, businessDate: '2026-11-02' },
    { invoiceId: 'i3', invoiceCode: 'INV-3', customerId: 'c9', amountOpen: 450, businessDate: '2026-11-03' },
  ];

  it('suggests same-customer invoices within tolerance, best first', () => {
    const s = suggestReconciliation(payments, invoices);
    expect(s).toHaveLength(2);
    const p1 = s[0]!;
    expect(p1.matches).toHaveLength(1);
    expect(p1.matches[0]!.invoiceId).toBe('i1');
    expect(p1.matches[0]!.confidence).toBe(100); // exact amount
    expect(p1.explanation).toContain('payments screen');
  });

  it('stays silent for other customers and misses beyond tolerance', () => {
    const s = suggestReconciliation(payments, invoices);
    // p2 (999.99) vs i2 (900): 11% off → no suggestion
    expect(s[1]!.matches).toHaveLength(0);
    expect(s[1]!.explanation).toContain('No open invoice');
  });

  it('refuses to match unidentified customer receipts across parties', () => {
    const r = suggestReconciliation([{ ...payments[0]!, customerId: null }], invoices);
    expect(r[0]!.matches).toEqual([]);
  });

  it('ignores invoices dated after the payment', () => {
    const s = suggestReconciliation(
      [{ paymentId: 'p3', paymentCode: 'RCP-3', customerId: 'c1', amount: 450, businessDate: '2026-10-15' }],
      [{ invoiceId: 'i9', invoiceCode: 'INV-9', customerId: 'c1', amountOpen: 450, businessDate: '2026-11-01' }],
    );
    expect(s[0]!.matches).toHaveLength(0);
  });
});

describe('profitabilityIntelligence', () => {
  it('ranks by margin and detects erosion between recent and prior windows', () => {
    const r = profitabilityIntelligence([
      { productId: 'p1', productCode: 'A', productName: 'Rice', revenue: 1000, cost: 600, revenueRecent: 500, costRecent: 480, revenuePrior: 500, costPrior: 250 },
      { productId: 'p2', productCode: 'B', productName: 'Oil', revenue: 800, cost: 200, revenueRecent: 400, costRecent: 80, revenuePrior: 400, costPrior: 120 },
    ]);
    expect(r.rows[0]!.productCode).toBe('B'); // 600 margin beats 400
    expect(r.rows[0]!.marginTrend).toBe('improving'); // 80% vs 70%
    expect(r.rows[1]!.marginTrend).toBe('eroding'); // 4% vs 50%
    expect(r.erodingCount).toBe(1);
    expect(r.blendedMarginPct).toBeCloseTo(((1800 - 800) / 1800) * 100, 4);
    expect(r.explanation).toContain('eroding');
  });

  it('is honest when windows have no revenue', () => {
    const r = profitabilityIntelligence([
      { productId: 'p1', productCode: 'A', productName: 'X', revenue: 0, cost: 0, revenueRecent: 0, costRecent: 0, revenuePrior: 0, costPrior: 0 },
    ]);
    expect(r.rows[0]!.marginTrend).toBe('insufficient');
    expect(r.blendedMarginPct).toBeNull();
  });
});

describe('stockCountPriority', () => {
  it('ranks a high-value, high-movement item to weekly cadence', () => {
    const rows = stockCountPriority([
      { productId: '1', productCode: 'GOLD', productName: 'Gold Bar', valueOnHand: 9000, movements90d: 30, daysSinceLastCount: 200, negativeAdjustments90d: 2 },
      { productId: '2', productCode: 'PEN', productName: 'Pen', valueOnHand: 1000, movements90d: 1, daysSinceLastCount: 5, negativeAdjustments90d: 0 },
    ]);
    expect(rows[0]!.productCode).toBe('GOLD');
    expect(rows[0]!.suggestedCadence).toBe('weekly');
    expect(rows[0]!.explanation).toContain('portfolio average');
    expect(rows[1]!.suggestedCadence).toBe('quarterly');
  });

  it('treats never-counted items as maximally stale', () => {
    const rows = stockCountPriority([
      { productId: '1', productCode: 'NEW', productName: 'New Item', valueOnHand: 5000, movements90d: 2, daysSinceLastCount: null, negativeAdjustments90d: 0 },
    ]);
    expect(rows[0]!.explanation).toContain('never counted');
    // 40 (value, single item = 1× average → 40×1/3) + 30×(2/1 capped? movements/max=2) + 20 + 0
    expect(rows[0]!.priorityScore).toBeGreaterThan(40);
  });
});
