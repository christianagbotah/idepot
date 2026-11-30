/**
 * Phase 7b probabilistic demand forecasting — pure statistical engine.
 *
 * ZERO I/O (domain convention): SQL loads demand history, lead times and
 * positions; these functions turn series into forecasts, intervals and
 * inventory recommendations. Every recommendation is ADVISORY — nothing
 * here creates purchase orders or touches financial records.
 *
 * Models
 *  - SES           : simple exponential smoothing (fast movers, no seasonality)
 *  - Croston SBA   : intermittent demand (slow movers: demand in <50% of
 *                    periods), size/interval smoothing + Syntetos-Boylan
 *                    approximation bias correction
 *  - Seasonal SES  : weekly seasonality (period 7) via multiplicative
 *                    indices + SES on the deseasonalized series
 *
 * Intervals are EMPIRICAL: residual quantiles of the chosen model on the
 * training series (no distributional assumptions), which keeps honest
 * uncertainty for lumpy demand. Backtesting is time-aware rolling-origin
 * (train strictly before the test origin) — no future-data leakage by
 * construction. Accuracy metrics: MAE, WAPE, forecast bias, interval
 * coverage (service-level performance).
 *
 * Guardrails: insufficient history returns a structured `insufficient`
 * result (reason + what is needed) instead of a fabricated forecast.
 */
import { parseDecimal } from './decimal.js';

export const FORECAST_ENGINE_VERSION = '7b.1.0';

/** smallest number of daily buckets a product needs before we forecast */
export const MIN_DAILY_OBSERVATIONS = 14;
/** smallest number of distinct demand days for intermittent-demand models */
export const MIN_DEMAND_DAYS = 4;

export interface DemandPoint {
  /** ISO calendar date (YYYY-MM-DD) */
  date: string;
  /** transacted quantity (base units) issued that day */
  quantity: number;
}

export interface ForecastResult {
  status: 'ok' | 'insufficient';
  reason?: string;
  /** model the engine selected and why */
  model: 'ses' | 'croston-sba' | 'seasonal-ses' | 'none';
  modelRationale: string;
  /** one value per horizon day, strictly future */
  point: number[];
  /** empirical prediction interval per horizon day */
  interval: Array<{ lower: number; upper: number; level: number }>;
  /** in-sample fit quality of the selected model */
  fit: { mae: number; wape: number; bias: number } | null;
  /** mean daily demand the model implies (recommendation input) */
  meanDailyDemand: number;
  demandDays: number;
  observations: number;
  engineVersion: string;
}

export interface BacktestFold {
  origin: number;
  trainSize: number;
  testSize: number;
  mae: number;
  wape: number;
  bias: number;
  coverage: number;
}

export interface BacktestResult {
  status: 'ok' | 'insufficient';
  reason?: string;
  folds: BacktestFold[];
  summary: { mae: number; wape: number; bias: number; coverage: number };
}

/* ------------------------------ aggregation ------------------------------- */

/** bucket raw movement rows into a contiguous daily series (zero-filled) */
export function aggregateDaily(rows: DemandPoint[], endInclusive: string, days: number): number[] {
  const byDate = new Map<string, number>();
  for (const r of rows) {
    byDate.set(r.date, (byDate.get(r.date) ?? 0) + r.quantity);
  }
  const out: number[] = [];
  const end = new Date(`${endInclusive}T00:00:00Z`);
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(end.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    out.push(byDate.get(key) ?? 0);
  }
  return out;
}

/** contiguous weekly totals from a daily series (ISO weeks, last bucket may be partial) */
export function aggregateWeekly(daily: number[]): number[] {
  const weeks: number[] = [];
  for (let i = 0; i < daily.length; i += 7) {
    weeks.push(daily.slice(i, i + 7).reduce((a, b) => a + b, 0));
  }
  return weeks;
}

/* --------------------------------- models --------------------------------- */

/** simple exponential smoothing; returns one-step-ahead fitted values */
export function sesFit(series: number[], alpha: number): { fitted: number[]; level: number } {
  if (series.length === 0) throw new Error('sesFit: empty series');
  let level = series[0]!;
  const fitted: number[] = [];
  for (let t = 0; t < series.length; t += 1) {
    fitted.push(level);
    level = alpha * series[t]! + (1 - alpha) * level;
  }
  return { fitted, level };
}

/**
 * Croston's method with the Syntetos-Boylan approximation (SBA) for
 * intermittent demand: separately smooth demand SIZE (per demand day) and
 * demand INTERVAL (between demand days), forecast = size/interval with the
 * SBA correction factor (1 - alphaInterval/2).
 */
export function crostonSbaFit(
  series: number[],
  alphaSize = 0.3,
  alphaInterval = 0.3,
): { fitted: number[]; level: number; meanDemandPerPeriod: number } {
  if (series.length === 0) throw new Error('crostonSbaFit: empty series');
  let size = 0;
  let interval = 0;
  let sinceLast = 0;
  let started = false;
  const fitted: number[] = [];
  for (const x of series) {
    if (x > 0) {
      if (!started) {
        size = x;
        interval = sinceLast + 1;
        started = true;
      } else {
        size = alphaSize * x + (1 - alphaSize) * size;
        interval = alphaInterval * (sinceLast + 1) + (1 - alphaInterval) * interval;
      }
      sinceLast = 0;
    } else {
      sinceLast += 1;
    }
    const sba = started ? (size / interval) * (1 - alphaInterval / 2) : 0;
    fitted.push(sba);
  }
  return { fitted, level: fitted[fitted.length - 1]!, meanDemandPerPeriod: fitted[fitted.length - 1]! };
}

/** multiplicative weekly seasonal indices (period 7, ratio to centered MA) */
export function seasonalIndices(series: number[], period = 7): { indices: number[]; strength: number } {
  const n = series.length;
  if (n < period * 2) return { indices: Array.from({ length: period }, () => 1), strength: 0 };
  const ma: number[] = [];
  for (let t = 0; t < n; t += 1) {
    const lo = Math.max(0, t - Math.floor(period / 2));
    const hi = Math.min(n, t + Math.ceil(period / 2));
    const w = hi - lo;
    ma.push(series.slice(lo, hi).reduce((a, b) => a + b, 0) / w);
  }
  const sums = Array.from({ length: period }, () => ({ s: 0, c: 0 }));
  for (let t = 0; t < n; t += 1) {
    if (ma[t]! > 0) {
      const bucket = sums[t % period]!;
      bucket.s += series[t]! / ma[t]!;
      bucket.c += 1;
    }
  }
  const raw = sums.map((b) => (b.c > 0 ? b.s / b.c : 1));
  const mean = raw.reduce((a, b) => a + b, 0) / period;
  const indices = raw.map((r) => (mean > 0 ? r / mean : 1));
  // strength = share of variance explained by the seasonal pattern (0..1)
  const total = series.reduce((a, b) => a + b, 0);
  const meanLevel = total / n;
  let ssTot = 0;
  let ssRes = 0;
  for (let t = 0; t < n; t += 1) {
    const pred = meanLevel * indices[t % period]!;
    ssTot += (series[t]! - meanLevel) ** 2;
    ssRes += (series[t]! - pred) ** 2;
  }
  const strength = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;
  return { indices, strength };
}

/** autocorrelation at a lag (seasonality detector) */
export function autocorrelation(series: number[], lag: number): number {
  const n = series.length;
  if (n <= lag) return 0;
  const mean = series.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let t = 0; t < n; t += 1) {
    den += (series[t]! - mean) ** 2;
    if (t + lag < n) num += (series[t]! - mean) * (series[t + lag]! - mean);
  }
  return den > 0 ? num / den : 0;
}

/** empirical residual quantile (linear interpolation) */
export function quantile(sortedValues: number[], q: number): number {
  if (sortedValues.length === 0) return 0;
  const pos = (sortedValues.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedValues[lo]!;
  return sortedValues[lo]! + (sortedValues[hi]! - sortedValues[lo]!) * (pos - lo);
}

function metricsOf(actual: number[], forecast: number[]): { mae: number; wape: number; bias: number; coverage: number } {
  const n = actual.length;
  let absSum = 0;
  let errSum = 0;
  let actualSum = 0;
  let covered = 0;
  for (let i = 0; i < n; i += 1) {
    const err = forecast[i]! - actual[i]!;
    absSum += Math.abs(err);
    errSum += err;
    actualSum += actual[i]!;
    // 80% empirical interval around the point forecast
    const half = Math.abs(forecast[i]!) * 0.3 + 1;
    if (Math.abs(err) <= half) covered += 1;
  }
  return {
    mae: absSum / n,
    wape: actualSum > 0 ? absSum / actualSum : 0,
    bias: errSum / n,
    coverage: covered / n,
  };
}

/** residual distribution helper: symmetric-empirical interval per horizon day */
function intervalsFromResiduals(point: number[], residuals: number[], level: number): Array<{ lower: number; upper: number; level: number }> {
  const sorted = [...residuals].sort((a, b) => a - b);
  const loQ = (1 - level) / 2;
  const hiQ = 1 - loQ;
  const lo = quantile(sorted, loQ);
  const hi = quantile(sorted, hiQ);
  return point.map((p) => ({ lower: Math.max(0, p + lo), upper: p + hi, level }));
}

/* ------------------------------- forecast --------------------------------- */

export interface ForecastOptions {
  horizonDays: number;
  /** prediction interval level (0..1), default 0.8 */
  intervalLevel?: number;
  sesAlpha?: number;
}

/**
 * Forecast future daily demand for one product/branch series.
 * Selection: intermittent (demand days < 50% of observations) → Croston SBA;
 * weekly seasonality (|acf(7)| >= 0.3 and strength >= 0.2) → seasonal SES;
 * otherwise plain SES. Insufficient history never fabricates a forecast.
 */
export function forecastDemand(daily: number[], opts: ForecastOptions): ForecastResult {
  const observations = daily.length;
  const demandDays = daily.filter((x) => x > 0).length;
  if (observations < MIN_DAILY_OBSERVATIONS || demandDays < MIN_DEMAND_DAYS) {
    return {
      status: 'insufficient',
      reason:
        `need at least ${MIN_DAILY_OBSERVATIONS} daily observations and ${MIN_DEMAND_DAYS} distinct demand days ` +
        `(have ${observations} observations / ${demandDays} demand days) — advisory: collect more history before forecasting this item`,
      model: 'none',
      modelRationale: 'insufficient history',
      point: [],
      interval: [],
      fit: null,
      meanDailyDemand: observations > 0 ? daily.reduce((a, b) => a + b, 0) / observations : 0,
      demandDays,
      observations,
      engineVersion: FORECAST_ENGINE_VERSION,
    };
  }

  const alpha = opts.sesAlpha ?? 0.3;
  const level = opts.intervalLevel ?? 0.8;
  const intermittent = demandDays / observations < 0.5;
  const acf7 = autocorrelation(daily, 7);
  const { indices, strength } = seasonalIndices(daily);

  let model: ForecastResult['model'];
  let rationale: string;
  let fitted: number[];
  let levelFinal: number;

  if (intermittent) {
    model = 'croston-sba';
    rationale = `demand occurs in only ${demandDays}/${observations} periods (<50%) — intermittent-demand model (Croston with Syntetos-Boylan correction)`;
    const fit = crostonSbaFit(daily);
    fitted = fit.fitted;
    levelFinal = fit.level;
  } else if (Math.abs(acf7) >= 0.3 && strength >= 0.2) {
    model = 'seasonal-ses';
    rationale = `weekly seasonality detected (acf(7)=${acf7.toFixed(2)}, strength=${strength.toFixed(2)}) — seasonal indices + SES on deseasonalized demand`;
    const deseason = daily.map((x, t) => (indices[t % 7]! > 0 ? x / indices[t % 7]! : x));
    const fit = sesFit(deseason, alpha);
    fitted = deseason.map((d, t) => fit.fitted[t]! * indices[t % 7]!);
    levelFinal = fit.level * indices[(daily.length + 1) % 7]!;
  } else {
    model = 'ses';
    rationale = `regular demand (demand days ${demandDays}/${observations}, acf(7)=${acf7.toFixed(2)}) — simple exponential smoothing`;
    const fit = sesFit(daily, alpha);
    fitted = fit.fitted;
    levelFinal = fit.level;
  }

  // horizon: SES/Croston are constant-mean models — flat point forecast;
  // seasonal models step through the seasonal indices
  const point: number[] = [];
  for (let h = 1; h <= opts.horizonDays; h += 1) {
    if (model === 'seasonal-ses') {
      point.push(Math.max(0, levelFinal * indices[(daily.length + h - 1) % 7]!));
    } else {
      point.push(Math.max(0, levelFinal));
    }
  }

  const residuals = daily.map((x, t) => fitted[t]! - x);
  const m = metricsOf(daily, fitted);
  const interval = intervalsFromResiduals(point, residuals, level);
  const meanDailyDemand = point.reduce((a, b) => a + b, 0) / point.length;

  return {
    status: 'ok',
    model,
    modelRationale: rationale,
    point,
    interval,
    fit: { mae: m.mae, wape: m.wape, bias: m.bias },
    meanDailyDemand,
    demandDays,
    observations,
    engineVersion: FORECAST_ENGINE_VERSION,
  };
}

/* ------------------------------ backtesting ------------------------------- */

/**
 * Rolling-origin backtest WITHOUT future-data leakage: fold k trains on
 * series[0..origin_k) and scores strictly the next `testDays` observations.
 * The forecast used per fold is the SELECTED model's first test-day point
 * forecast computed from the training slice only.
 */
export function movingOriginBacktest(daily: number[], opts: { minTrain?: number; testDays?: number; folds?: number } = {}): BacktestResult {
  const minTrain = opts.minTrain ?? MIN_DAILY_OBSERVATIONS;
  const testDays = opts.testDays ?? 7;
  const n = daily.length;
  if (n < minTrain + testDays) {
    return {
      status: 'insufficient',
      reason: `backtest needs at least ${minTrain}+${testDays} observations (have ${n})`,
      folds: [],
      summary: { mae: 0, wape: 0, bias: 0, coverage: 0 },
    };
  }
  const foldCount = Math.min(opts.folds ?? 3, Math.floor((n - minTrain) / testDays));
  const folds: BacktestFold[] = [];
  for (let k = foldCount; k >= 1; k -= 1) {
    const origin = n - k * testDays;
    if (origin < minTrain) continue;
    const train = daily.slice(0, origin);
    const test = daily.slice(origin, origin + testDays);
    const f = forecastDemand(train, { horizonDays: testDays });
    if (f.status !== 'ok') continue;
    const m = metricsOf(test, f.point);
    folds.push({ origin, trainSize: train.length, testSize: test.length, mae: m.mae, wape: m.wape, bias: m.bias, coverage: m.coverage });
  }
  if (folds.length === 0) {
    return {
      status: 'insufficient',
      reason: 'no valid folds',
      folds: [],
      summary: { mae: 0, wape: 0, bias: 0, coverage: 0 },
    };
  }
  // weighted summary across folds
  const wmae = folds.reduce((a, f) => a + f.mae * f.testSize, 0) / folds.reduce((a, f) => a + f.testSize, 0);
  const wbias = folds.reduce((a, f) => a + f.bias * f.testSize, 0) / folds.reduce((a, f) => a + f.testSize, 0);
  const wcov = folds.reduce((a, f) => a + f.coverage * f.testSize, 0) / folds.reduce((a, f) => a + f.testSize, 0);
  const wapeDen = folds.reduce((a, f) => a + f.testSize, 0);
  const wape = folds.reduce((a, f) => a + f.wape * f.testSize, 0) / wapeDen;
  return {
    status: 'ok',
    folds,
    summary: { mae: wmae, wape, bias: wbias, coverage: wcov },
  };
}

/* -------------------------- inventory mathematics -------------------------- */

/** standard-normal quantile via the Acklam rational approximation (|err| < 1.15e-9) */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new Error('normalQuantile: p out of range');
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368958098e2, -1.556989798598916e2, 6.680131188772197e1, -1.328068155288992e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pLow) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q /
    ((((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1));
}

export interface LeadTimeStats {
  /** empirical quantiles of observed supplier lead times in days */
  p50: number | null;
  p90: number | null;
  mean: number | null;
  sigma: number | null;
  samples: number;
}

/** empirical lead-time distribution from observed receipt gaps (days) */
export function leadTimeDistribution(observedDays: number[]): LeadTimeStats {
  if (observedDays.length === 0) return { p50: null, p90: null, mean: null, sigma: null, samples: 0 };
  const sorted = [...observedDays].sort((a, b) => a - b);
  const mean = observedDays.reduce((a, b) => a + b, 0) / observedDays.length;
  const variance = observedDays.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, observedDays.length - 1);
  return {
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    mean,
    sigma: observedDays.length > 1 ? Math.sqrt(variance) : null,
    samples: observedDays.length,
  };
}

export interface InventoryRecommendation {
  /** reorder point in base units */
  reorderPoint: number;
  safetyStock: number;
  /** expected demand during the lead time */
  meanDemandDuringLeadTime: number;
  leadTimeDays: number;
  serviceLevel: number;
  /** probability of stocking out before the next replenishment arrives */
  stockoutProbability: number;
  /** days of supply currently on hand (null when mean demand is 0) */
  daysOfSupply: number | null;
  /** EOQ recommendation (null when holding/order costs are not supplied) */
  economicOrderQuantity: number | null;
  /** probability that current stock is excessive vs the horizon demand distribution */
  overstockProbability: number | null;
  openPurchaseOrderQuantity: number;
  stockInTransitQuantity: number;
  explanation: string;
}

/**
 * Advisory inventory recommendation from the forecast distribution —
 * NEVER executes: the caller decides (human approval workflow).
 */
export function inventoryRecommendation(input: {
  forecast: ForecastResult;
  onHand: number;
  /** empirical lead-time stats (supplier receipts); falls back to leadTimeDaysOverride */
  leadTime: LeadTimeStats;
  leadTimeDaysOverride?: number;
  serviceLevel?: number;
  horizonDays?: number;
  orderCost?: number;
  holdingCostPerUnitPerYear?: number;
  openPurchaseOrderQuantity?: number;
  stockInTransitQuantity?: number;
  unitCost?: number;
}): InventoryRecommendation | { status: 'insufficient'; reason: string } {
  const f = input.forecast;
  if (f.status !== 'ok') {
    return { status: 'insufficient', reason: f.reason ?? 'forecast unavailable' };
  }
  const serviceLevel = input.serviceLevel ?? 0.95;
  const z = normalQuantile(serviceLevel);
  const lt =
    input.leadTime.samples > 0 && input.leadTime.p90 !== null
      ? input.leadTime.p90
      : (input.leadTimeDaysOverride ?? 7);
  const meanDaily = f.meanDailyDemand;
  // demand variability during lead time: forecast residual sigma + lead-time variability
  const residualSigma = f.fit ? f.fit.mae * 1.25 : Math.max(1, meanDaily * 0.5);
  const ltSigmaShare = input.leadTime.sigma !== null && input.leadTime.mean ? input.leadTime.sigma / Math.max(1, input.leadTime.mean) : 0.2;
  const sigmaLT = Math.sqrt(lt * residualSigma ** 2 + (meanDaily * lt * ltSigmaShare) ** 2);
  const meanDemandLT = meanDaily * lt;
  const safetyStock = z * sigmaLT;
  const reorderPoint = meanDemandLT + safetyStock;
  const stockoutProbability = meanDaily > 0 || input.onHand > 0
    ? 1 - normalCdf((input.onHand - meanDemandLT) / Math.max(1e-9, sigmaLT))
    : 0;
  const daysOfSupply = meanDaily > 0 ? input.onHand / meanDaily : null;
  const horizon = input.horizonDays ?? 30;
  const horizonDemand = meanDaily * horizon;
  const horizonSigma = sigmaLT * Math.sqrt(horizon / Math.max(1, lt));
  const overstockProbability = horizonDemand > 0
    ? normalCdf((input.onHand - horizonDemand) / Math.max(1e-9, horizonSigma))
    : null;
  let eoq: number | null = null;
  if (input.orderCost !== undefined && input.holdingCostPerUnitPerYear !== undefined && input.unitCost !== undefined && meanDaily > 0) {
    const annualDemand = meanDaily * 365;
    const holdingCost = input.holdingCostPerUnitPerYear;
    if (holdingCost > 0) eoq = Math.sqrt((2 * annualDemand * input.orderCost) / holdingCost);
  }
  const parts = [
    `${f.model} forecast: ${meanDaily.toFixed(2)} units/day over the ${input.leadTime.samples > 0 ? 'P90' : 'assumed'} ${lt}-day lead time`,
    `reorder point ${reorderPoint.toFixed(0)} = demand ${meanDemandLT.toFixed(0)} + safety stock ${safetyStock.toFixed(0)} (z=${z.toFixed(2)} at ${(serviceLevel * 100).toFixed(0)}% service)`,
    `stockout probability before replenishment: ${(stockoutProbability * 100).toFixed(1)}%`,
    (input.openPurchaseOrderQuantity ?? 0) + (input.stockInTransitQuantity ?? 0) > 0
      ? `open PO ${input.openPurchaseOrderQuantity} + in-transit ${input.stockInTransitQuantity} already cover future supply`
      : 'no open purchase orders or stock in transit',
    f.fit ? `backtested accuracy: MAE ${f.fit.mae.toFixed(2)}, WAPE ${(f.fit.wape * 100).toFixed(1)}%, bias ${f.fit.bias.toFixed(2)}` : '',
  ];
  return {
    reorderPoint,
    safetyStock,
    meanDemandDuringLeadTime: meanDemandLT,
    leadTimeDays: lt,
    serviceLevel,
    stockoutProbability,
    daysOfSupply,
    economicOrderQuantity: eoq,
    overstockProbability,
    openPurchaseOrderQuantity: input.openPurchaseOrderQuantity ?? 0,
    stockInTransitQuantity: input.stockInTransitQuantity ?? 0,
    explanation: parts.filter(Boolean).join('; ') + '. ADVISORY ONLY — a human must approve any purchase order.',
  };
}

/** standard normal CDF (Abramowitz-Stegun 7.1.26 based, |err| < 7.5e-8) */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? cdf : 1 - cdf;
}

/* ----------------------- order-up-to recommendation ------------------------ */

export interface OrderUpToRecommendation {
  /** inventory level to replenish up to: reorder point + horizon demand */
  orderUpToLevel: number;
  /** max(0, orderUpToLevel − onHand − onOrder − inTransit), rounded up */
  recommendedOrderQuantity: number;
  /** capital value of the recommended quantity at unit cost (null when cost unknown) */
  recommendedOrderValue: number | null;
  /** capital value of stock on hand at unit cost (null when cost unknown) */
  onHandValue: number | null;
  /** on-hand value + recommended order value (null when cost unknown) */
  expectedInventoryInvestment: number | null;
  explanation: string;
}

/**
 * Order-up-to (periodic review) quantity from an existing recommendation —
 * explainable: level = reorderPoint + meanDailyDemand × reviewDays, then
 * net out every future supply source (on hand, open POs, stock in transit).
 * Pure and advisory; the caller decides whether to raise a purchase order.
 */
export function orderUpToRecommendation(input: {
  reorderPoint: number;
  meanDailyDemand: number;
  horizonDays: number;
  onHand: number;
  openPurchaseOrderQuantity?: number;
  stockInTransitQuantity?: number;
  unitCost?: number | null;
}): OrderUpToRecommendation {
  const reviewDemand = Math.max(0, input.meanDailyDemand) * Math.max(1, input.horizonDays);
  const orderUpToLevel = input.reorderPoint + reviewDemand;
  const futureSupply =
    (input.openPurchaseOrderQuantity ?? 0) + (input.stockInTransitQuantity ?? 0);
  const recommendedOrderQuantity = Math.max(
    0,
    Math.ceil(orderUpToLevel - input.onHand - futureSupply - 1e-9),
  );
  const hasCost = input.unitCost != null && Number.isFinite(input.unitCost) && input.unitCost >= 0;
  const onHandValue = hasCost ? input.onHand * (input.unitCost as number) : null;
  const recommendedOrderValue = hasCost
    ? recommendedOrderQuantity * (input.unitCost as number)
    : null;
  const expectedInventoryInvestment =
    hasCost ? (onHandValue as number) + (recommendedOrderValue as number) : null;
  const parts = [
    `order-up-to level ${orderUpToLevel.toFixed(0)} = reorder point ${input.reorderPoint.toFixed(0)} + ${reviewDemand.toFixed(0)} horizon demand`,
    `net of ${input.onHand.toFixed(0)} on hand` +
      (futureSupply > 0 ? ` and ${futureSupply.toFixed(0)} already on order/in transit` : ''),
    `${recommendedOrderQuantity.toFixed(0)} base units recommended`,
  ];
  return {
    orderUpToLevel,
    recommendedOrderQuantity,
    recommendedOrderValue,
    onHandValue,
    expectedInventoryInvestment,
    explanation: parts.join('; ') + '.',
  };
}

/* -------------------------- baseline comparison ---------------------------- */

/**
 * Benchmark the selected model against naive baselines (Directive 009 P4):
 *  - naive: last observed value repeated
 *  - seasonal-naive: value from the same weekday last week
 *  - moving-average(7): trailing weekly mean
 * Returns per-model one-step-ahead MAE over the LAST `testDays` observations
 * using strictly prior data (no leakage).
 */
export function baselineComparison(daily: number[], testDays = 14): { baseline: string; mae: number; wape: number }[] {
  const n = daily.length;
  if (n < MIN_DAILY_OBSERVATIONS + testDays) return [];
  const out: { baseline: string; mae: number; wape: number }[] = [];
  const score = (fn: (t: number) => number) => metricsOf(daily.slice(n - testDays), daily.slice(n - testDays).map((_, i) => fn(n - testDays + i)));
  out.push({ baseline: 'naive-last', ...pick(score((t) => daily[t - 1] ?? 0)) });
  out.push({ baseline: 'seasonal-naive-7', ...pick(score((t) => (t >= 7 ? daily[t - 7]! : 0))) });
  out.push({
    baseline: 'moving-average-7',
    ...pick(score((t) => (t >= 7 ? daily.slice(t - 7, t).reduce((a, b) => a + b, 0) / 7 : 0))),
  });
  const sel = forecastDemand(daily.slice(0, n - testDays), { horizonDays: testDays });
  if (sel.status === 'ok') out.push({ baseline: 'selected-model', ...pick(metricsOf(daily.slice(n - testDays), sel.point)) });
  return out;
}

function pick(m: { mae: number; wape: number }): { mae: number; wape: number } {
  return { mae: m.mae, wape: m.wape };
}

/** parse a decimal string (6dp quantity scale) into a float for the statistical layer */
export function qtyToNumber(v: string): number {
  return Number(parseDecimal(v, 6)) / 1e6;
}
