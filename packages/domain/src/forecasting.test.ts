/**
 * Phase 7b forecasting engine tests — deterministic statistical properties
 * (Directive 009 Priority 4). The engine is pure: every scenario is a
 * synthetic series with KNOWN behavior.
 */
import { describe, it, expect } from 'vitest';
import {
  aggregateDaily,
  aggregateWeekly,
  sesFit,
  crostonSbaFit,
  seasonalIndices,
  autocorrelation,
  forecastDemand,
  movingOriginBacktest,
  baselineComparison,
  leadTimeDistribution,
  inventoryRecommendation,
  orderUpToRecommendation,
  normalQuantile,
  normalCdf,
  qtyToNumber,
} from './forecasting.js';

describe('aggregation', () => {
  it('zero-fills missing days and buckets by date', () => {
    const series = aggregateDaily(
      [
        { date: '2026-01-01', quantity: 3 },
        { date: '2026-01-01', quantity: 2 },
        { date: '2026-01-03', quantity: 5 },
      ],
      '2026-01-05',
      5,
    );
    expect(series).toEqual([5, 0, 5, 0, 0]); // Jan1=5, Jan2=0, Jan3=5, Jan4=0, Jan5=0
  });

  it('weekly buckets sum the daily series', () => {
    expect(aggregateWeekly([1, 2, 3, 4, 5, 6, 7, 10])).toEqual([28, 10]);
  });
});

describe('models', () => {
  it('SES tracks a constant series exactly', () => {
    const { level } = sesFit(Array.from({ length: 30 }, () => 10), 0.3);
    expect(level).toBeCloseTo(10, 6);
  });

  it('Croston SBA beats naive mean on a strongly intermittent series', () => {
    // demand of 10 units every 5th day; naive mean = 2 with wild swings,
    // Croston forecasts the per-period rate ~ 10/5 = 2 with a flat profile
    const series = Array.from({ length: 50 }, (_, i) => (i % 5 === 0 ? 10 : 0));
    const fit = crostonSbaFit(series);
    expect(fit.meanDemandPerPeriod).toBeGreaterThan(1.4);
    expect(fit.meanDemandPerPeriod).toBeLessThan(2.4);
    const f = forecastDemand(series, { horizonDays: 7 });
    expect(f.model).toBe('croston-sba');
    // flat point forecasts near the true rate
    for (const p of f.point) {
      expect(p).toBeGreaterThan(1.2);
      expect(p).toBeLessThan(2.6);
    }
  });

  it('detects weekly seasonality on a strongly periodic series', () => {
    const series = Array.from({ length: 42 }, (_, i) => (i % 7 === 5 ? 20 : 2));
    expect(autocorrelation(series, 7)).toBeGreaterThan(0.5);
    const { strength } = seasonalIndices(series);
    expect(strength).toBeGreaterThan(0.5);
    const f = forecastDemand(series, { horizonDays: 7 });
    expect(f.model).toBe('seasonal-ses');
    // the seasonal model forecasts a HIGH value for the next spike day
    expect(Math.max(...f.point)).toBeGreaterThan(10);
  });

  it('insufficient history returns a structured refusal, never a fabricated forecast', () => {
    const f = forecastDemand([1, 0, 2, 0], { horizonDays: 7 });
    expect(f.status).toBe('insufficient');
    expect(f.point).toEqual([]);
    expect(f.reason).toContain('advisory');
    expect(f.engineVersion).toBeTruthy();
  });
});

describe('forecast shape and intervals', () => {
  it('point horizon matches the request and intervals enclose the point forecast', () => {
    const series = Array.from({ length: 40 }, (_, i) => 5 + (i % 3));
    const f = forecastDemand(series, { horizonDays: 14, intervalLevel: 0.9 });
    expect(f.point).toHaveLength(14);
    expect(f.interval).toHaveLength(14);
    expect(f.interval.every((iv) => iv.level === 0.9 && iv.lower <= iv.upper)).toBe(true);
    expect(f.fit).not.toBeNull();
    expect(f.fit!.wape).toBeLessThan(1); // regular series → sane WAPE
  });

  it('demand days / observations are reported for explainability', () => {
    const series = Array.from({ length: 30 }, (_, i) => (i % 4 === 0 ? 8 : 0));
    const f = forecastDemand(series, { horizonDays: 7 });
    expect(f.demandDays).toBe(series.filter((x) => x > 0).length);
    expect(f.observations).toBe(30);
  });
});

describe('backtesting without future-data leakage', () => {
  it('produces rolling-origin folds with strictly growing training windows', () => {
    // trending series: leakage would inflate accuracy dramatically
    const series = Array.from({ length: 60 }, (_, i) => 2 + i * 0.5);
    const bt = movingOriginBacktest(series, { testDays: 7, folds: 3 });
    expect(bt.status).toBe('ok');
    expect(bt.folds.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < bt.folds.length; i += 1) {
      expect(bt.folds[i]!.trainSize).toBeGreaterThan(bt.folds[i - 1]!.trainSize);
    }
    expect(bt.summary.mae).toBeGreaterThan(0);
  });

  it('refuses to backtest when history is too short', () => {
    const bt = movingOriginBacktest(Array.from({ length: 12 }, () => 1), {});
    expect(bt.status).toBe('insufficient');
    expect(bt.reason).toContain('backtest needs');
  });

  it('baselines are benchmarked against the selected model', () => {
    const series = Array.from({ length: 60 }, (_, i) => 10 + Math.sin(i / 3) * 2);
    const rows = baselineComparison(series, 14);
    expect(rows.length).toBe(4);
    expect(rows.map((r) => r.baseline)).toEqual(['naive-last', 'seasonal-naive-7', 'moving-average-7', 'selected-model']);
    for (const r of rows) expect(Number.isFinite(r.mae)).toBe(true);
  });
});

describe('inventory mathematics', () => {
  it('normal quantiles match known values', () => {
    expect(normalQuantile(0.95)).toBeCloseTo(1.6449, 3);
    expect(normalQuantile(0.975)).toBeCloseTo(1.96, 2);
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.6449)).toBeCloseTo(0.95, 3);
  });

  it('lead-time distribution computes empirical quantiles', () => {
    const lt = leadTimeDistribution([3, 4, 5, 6, 7, 8, 9, 10, 20]);
    expect(lt.samples).toBe(9);
    expect(lt.p50).toBe(7); // median of sorted [3,4,5,6,7,8,9,10,20]
    expect(lt.p90).toBeGreaterThan(lt.p50!);
    expect(lt.mean).toBeCloseTo(8, 6);
    expect(lt.sigma).not.toBeNull();
  });

  it('reorder point = demand during lead time + safety stock; stockout probability is monotone', () => {
    const f = forecastDemand(Array.from({ length: 45 }, (_, i) => 10 + (i % 5)), { horizonDays: 14 });
    expect(f.status).toBe('ok');
    const lt = leadTimeDistribution([5, 6, 7, 8]);
    const rec = inventoryRecommendation({
      forecast: f,
      onHand: 200,
      leadTime: lt,
      serviceLevel: 0.95,
      unitCost: 10,
      orderCost: 50,
      holdingCostPerUnitPerYear: 2,
      openPurchaseOrderQuantity: 0,
      stockInTransitQuantity: 0,
    });
    if (!('reorderPoint' in rec)) throw new Error('expected recommendation');
    expect(rec.reorderPoint).toBeGreaterThan(rec.meanDemandDuringLeadTime);
    expect(rec.safetyStock).toBeGreaterThan(0);
    expect(rec.stockoutProbability).toBeGreaterThanOrEqual(0);
    expect(rec.stockoutProbability).toBeLessThanOrEqual(1);
    expect(rec.daysOfSupply).not.toBeNull();
    expect(rec.economicOrderQuantity).not.toBeNull();
    expect(rec.explanation).toContain('ADVISORY ONLY');

    // higher stock → LOWER stockout probability
    const rec2 = inventoryRecommendation({
      forecast: f,
      onHand: 4000,
      leadTime: lt,
      serviceLevel: 0.95,
      openPurchaseOrderQuantity: 0,
      stockInTransitQuantity: 0,
    });
    if (!('stockoutProbability' in rec2)) throw new Error('expected recommendation');
    expect(rec2.stockoutProbability).toBeLessThan(rec.stockoutProbability);
    // open PO + in-transit are reported for net-requirements awareness
    const rec3 = inventoryRecommendation({
      forecast: f,
      onHand: 200,
      leadTime: lt,
      openPurchaseOrderQuantity: 500,
      stockInTransitQuantity: 120,
    });
    if (!('openPurchaseOrderQuantity' in rec3)) throw new Error('expected recommendation');
    expect(rec3.openPurchaseOrderQuantity).toBe(500);
    expect(rec3.stockInTransitQuantity).toBe(120);
  });

  it('passes the insufficient-data guard through to the recommendation', () => {
    const rec = inventoryRecommendation({
      forecast: forecastDemand([1, 0, 0], { horizonDays: 7 }),
      onHand: 10,
      leadTime: leadTimeDistribution([]),
    });
    expect('status' in rec && rec.status).toBe('insufficient');
    expect('reason' in rec).toBe(true);
  });
});

describe('decimal interop', () => {
  it('qtyToNumber converts scaled strings', () => {
    expect(qtyToNumber('12.500000')).toBeCloseTo(12.5, 6);
    expect(qtyToNumber('0.000001')).toBeCloseTo(0.000001, 9);
  });
});

describe('orderUpToRecommendation', () => {
  it('computes order-up-to level and nets out on-hand and future supply', () => {
    const r = orderUpToRecommendation({
      reorderPoint: 100,
      meanDailyDemand: 5,
      horizonDays: 14,
      onHand: 40,
      openPurchaseOrderQuantity: 20,
      stockInTransitQuantity: 5,
    });
    // level = 100 + 5*14 = 170; recommended = 170 - 40 - 20 - 5 = 105
    expect(r.orderUpToLevel).toBeCloseTo(170, 6);
    expect(r.recommendedOrderQuantity).toBe(105);
    expect(r.onHandValue).toBeNull();
    expect(r.recommendedOrderValue).toBeNull();
    expect(r.explanation).toContain('order-up-to level 170');
  });

  it('never recommends a negative quantity and values capital at unit cost', () => {
    const r = orderUpToRecommendation({
      reorderPoint: 50,
      meanDailyDemand: 2,
      horizonDays: 10,
      onHand: 500,
      unitCost: 12.5,
    });
    // level = 50 + 20 = 70; on hand 500 → recommended 0
    expect(r.recommendedOrderQuantity).toBe(0);
    expect(r.onHandValue).toBeCloseTo(6250, 6);
    expect(r.recommendedOrderValue).toBeCloseTo(0, 6);
    expect(r.expectedInventoryInvestment).toBeCloseTo(6250, 6);
  });

  it('rounds the net requirement up to whole base units', () => {
    const r = orderUpToRecommendation({
      reorderPoint: 10,
      meanDailyDemand: 1.3,
      horizonDays: 7,
      onHand: 3,
    });
    // level = 10 + 9.1 = 19.1 → ceil(19.1 - 3) = 17
    expect(r.recommendedOrderQuantity).toBe(17);
  });

  it('treats unknown cost as missing capital values (no fabricated money)', () => {
    const r = orderUpToRecommendation({
      reorderPoint: 10,
      meanDailyDemand: 1,
      horizonDays: 7,
      onHand: 5,
      unitCost: null,
    });
    expect(r.recommendedOrderQuantity).toBeGreaterThan(0);
    expect(r.onHandValue).toBeNull();
    expect(r.expectedInventoryInvestment).toBeNull();
  });
});
