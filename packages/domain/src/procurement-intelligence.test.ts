import { describe, it, expect } from 'vitest';
import {
  purchasePriceTrend,
  selectSupplier,
  supplierPerformance,
  type ProcurementObservation,
  type SupplierCandidate,
} from './procurement-intelligence.js';

function obs(overrides: Partial<ProcurementObservation> = {}): ProcurementObservation {
  return {
    supplierId: 's1',
    productId: 'p1',
    orderedAt: '2026-11-01T08:00:00Z',
    receivedAt: '2026-11-04T08:00:00Z',
    leadDays: 3,
    agreedLeadDays: null,
    orderedQty: 100,
    receivedQty: 100,
    rejectedQty: 0,
    unitPrice: 10,
    ...overrides,
  };
}

describe('supplierPerformance', () => {
  it('computes on-time rate from agreed lead days and fill/rejection rates', () => {
    const report = supplierPerformance([
      obs({ agreedLeadDays: 5, leadDays: 3, orderedQty: 100, receivedQty: 90, rejectedQty: 10, unitPrice: 10 }),
      obs({ agreedLeadDays: 5, leadDays: 7, orderedQty: 100, receivedQty: 100, rejectedQty: 0, unitPrice: 10 }),
    ]);
    expect(report.suppliers).toHaveLength(1);
    const s = report.suppliers[0]!;
    expect(s.deliveries).toBe(2);
    expect(s.onTimeRate).toBeCloseTo(0.5, 6);
    expect(s.fillRate).toBeCloseTo(0.95, 6);
    expect(s.rejectionRate).toBeCloseTo(10 / 190, 6);
    expect(s.p50LeadDays).toBe(5); // interpolated median of [3,7]
    expect(s.p90LeadDays).toBe(6.6);
    // composite respects the documented weights
    const expected =
      0.4 * s.components.delivery +
      0.25 * s.components.fill +
      0.15 * s.components.rejection +
      0.2 * s.components.price;
    expect(s.score).toBeCloseTo(Math.round(expected * 10) / 10, 6);
    expect(s.explanation).toContain('on time 50%');
  });

  it('falls back to schedule consistency when no lead time was agreed', () => {
    const report = supplierPerformance([
      obs({ leadDays: 4 }),
      obs({ leadDays: 4 }),
      obs({ leadDays: 4 }),
    ]);
    const s = report.suppliers[0]!;
    expect(s.onTimeRate).toBeNull();
    expect(s.consistency).toBeCloseTo(1, 6); // zero variance → perfectly consistent
    expect(s.components.delivery).toBe(100);
    expect(s.explanation).toContain('schedule consistency');
  });

  it('scores cheaper suppliers higher on multi-supplier products (peer-relative)', () => {
    const observations = [
      obs({ supplierId: 'cheap', productId: 'p1', unitPrice: 8 }),
      obs({ supplierId: 'expensive', productId: 'p1', unitPrice: 12 }),
    ];
    const report = supplierPerformance(observations);
    const cheap = report.suppliers.find((s) => s.supplierId === 'cheap')!;
    const expensive = report.suppliers.find((s) => s.supplierId === 'expensive')!;
    expect(cheap.components.price).toBeGreaterThan(expensive.components.price);
    expect(cheap.components.price).toBeGreaterThan(50);
    expect(expensive.components.price).toBeLessThan(50);
  });

  it('keeps price neutral when a product has a single supplier (no peer evidence)', () => {
    const report = supplierPerformance([obs({ productId: 'solo', unitPrice: 999 })]);
    const s = report.suppliers[0]!;
    expect(s.components.price).toBe(50); // NEUTRAL, not fabricated
  });

  it('ignores suppliers with no observations entirely', () => {
    const report = supplierPerformance([]);
    expect(report.suppliers).toHaveLength(0);
  });

  it('respects custom weights', () => {
    const report = supplierPerformance([obs()], {
      weights: { delivery: 1, fill: 0, rejection: 0, price: 0 },
    });
    const s = report.suppliers[0]!;
    expect(s.score).toBe(s.components.delivery);
    expect(report.weights.delivery).toBe(1);
  });
});

describe('purchasePriceTrend', () => {
  it('detects a rising trend above the stable band', () => {
    const t = purchasePriceTrend([
      { date: '2026-10-01', unitPrice: 10 },
      { date: '2026-10-15', unitPrice: 10.5 },
      { date: '2026-11-01', unitPrice: 11 },
    ]);
    expect(t.direction).toBe('rising');
    expect(t.changePct).toBeCloseTo(10, 6);
    expect(t.samples).toBe(3);
    expect(t.min).toBe(10);
    expect(t.max).toBe(11);
  });

  it('detects falling and stable trends', () => {
    const falling = purchasePriceTrend([
      { date: '2026-10-01', unitPrice: 12 },
      { date: '2026-11-01', unitPrice: 10 },
    ]);
    expect(falling.direction).toBe('falling');
    const stable = purchasePriceTrend([
      { date: '2026-10-01', unitPrice: 10 },
      { date: '2026-11-01', unitPrice: 10.1 },
    ]);
    expect(stable.direction).toBe('stable');
  });

  it('is honest with insufficient samples', () => {
    expect(purchasePriceTrend([]).direction).toBe('insufficient');
    expect(purchasePriceTrend([{ date: '2026-11-01', unitPrice: 5 }]).changePct).toBeNull();
    const t = purchasePriceTrend([{ date: '2026-11-01', unitPrice: 5 }]);
    expect(t.first).toBe(5);
    expect(t.last).toBe(5);
  });
});

describe('selectSupplier', () => {
  const candidates: SupplierCandidate[] = [
    { supplierId: 'fast-but-pricey', score: 80, p90LeadDays: 2, latestUnitPrice: 12 },
    { supplierId: 'slow-but-cheap', score: 85, p90LeadDays: 10, latestUnitPrice: 8 },
  ];

  it('prefers shortest reliable lead time for urgent reorders', () => {
    const sel = selectSupplier(candidates, { urgent: true });
    expect(sel.supplierId).toBe('fast-but-pricey');
    expect(sel.rationale).toContain('shortest reliable lead time');
  });

  it('prefers the highest composite score otherwise', () => {
    const sel = selectSupplier(candidates, { urgent: false });
    expect(sel.supplierId).toBe('slow-but-cheap');
    expect(sel.rationale).toContain('Highest composite score (85)');
  });

  it('explains when no candidate has evidence', () => {
    const sel = selectSupplier([], {});
    expect(sel.supplierId).toBeNull();
    expect(sel.rationale).toContain('must be confirmed manually');
  });

  it('falls back to score when urgent but no lead-time evidence exists', () => {
    const sel = selectSupplier(
      [
        { supplierId: 'a', score: 70, p90LeadDays: null, latestUnitPrice: 5 },
        { supplierId: 'b', score: 90, p90LeadDays: null, latestUnitPrice: 6 },
      ],
      { urgent: true },
    );
    expect(sel.supplierId).toBe('b');
    expect(sel.rationale).toContain('no lead-time evidence');
  });
});
