'use client';

/**
 * Directive 010 Priority 1 — probabilistic demand-forecast dashboard.
 * Every number comes from the live advisory endpoint
 * `GET /intelligence/demand-forecast` (real posted-invoice demand history,
 * backtested accuracy, empirical intervals, lead-time distributions).
 * No hardcoded figures. Insufficient-data products are shown as such.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from '../../../../lib/session';
import { apiFetch, apiErrorMessage, qs } from '../../../../lib/api';
import type { ListDto } from '../../../../lib/types';
import ForecastChart from '../../../../components/forecast-chart';

type Recommendation = {
  reorderPoint: number;
  safetyStock: number;
  meanDemandDuringLeadTime: number;
  leadTimeDays: number;
  serviceLevel: number;
  stockoutProbability: number;
  daysOfSupply: number | null;
  economicOrderQuantity: number | null;
  overstockProbability: number | null;
  openPurchaseOrderQuantity: number;
  stockInTransitQuantity: number;
  explanation: string;
};

type OrderUpTo = {
  orderUpToLevel: number;
  recommendedOrderQuantity: number;
  recommendedOrderValue: number | null;
  onHandValue: number | null;
  expectedInventoryInvestment: number | null;
  explanation: string;
};

interface ForecastItem {
  productId: string;
  productCode: string;
  productName: string;
  onHandBase: number;
  unitCost: number | null;
  history: number[];
  leadTime: { p50: number | null; p90: number | null; mean: number | null; sigma: number | null; samples: number };
  forecast: {
    status: 'ok' | 'insufficient';
    reason?: string;
    model: string;
    modelRationale: string;
    point: number[];
    interval: Array<{ lower: number; upper: number; level: number }>;
    fit: { mae: number; wape: number; bias: number } | null;
    meanDailyDemand: number;
    demandDays: number;
    observations: number;
  };
  backtest: {
    status: 'ok' | 'insufficient';
    reason?: string;
    summary: { mae: number; wape: number; bias: number; coverage: number };
  };
  baselines: Array<{ baseline: string; mae: number; wape: number }>;
  recommendation: Recommendation | { status: 'insufficient'; reason: string };
  orderUpTo: OrderUpTo | { status: 'insufficient'; reason: string };
}

interface ForecastReport {
  engineVersion: string;
  windowDays: number;
  horizonDays: number;
  warehouseId: string | null;
  generatedAt: string;
  generatedBy: string;
  productsConsidered: number;
  historyDates: string[];
  horizonDates: string[];
  investment: {
    onHandValue: number;
    recommendedOrderValue: number;
    expectedInventoryInvestment: number;
    productsWithCost: number;
    productsWithoutCost: number;
  };
  items: ForecastItem[];
}

interface WarehouseRow { id: string; name: string; code: string | null }

const WINDOW_CHOICES = [30, 60, 90, 180, 365];
const HORIZON_CHOICES = [7, 14, 30, 60];
const SERVICE_CHOICES = [0.9, 0.95, 0.98, 0.99];

function cedis(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `₵ ${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function pct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}
function num(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function hasRecommendation(r: ForecastItem['recommendation']): r is Recommendation {
  return 'reorderPoint' in r;
}
function hasOrderUpTo(r: ForecastItem['orderUpTo']): r is OrderUpTo {
  return 'orderUpToLevel' in r;
}

function csvEscape(v: string | number | null): string {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default function ForecastDashboardPage() {
  const session = useSession();
  const [report, setReport] = useState<ForecastReport | null>(null);
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [windowDays, setWindowDays] = useState(90);
  const [horizonDays, setHorizonDays] = useState(14);
  const [serviceLevel, setServiceLevel] = useState(0.95);
  const [search, setSearch] = useState('');
  const [minTotalDemand, setMinTotalDemand] = useState('');
  const [maxProducts, setMaxProducts] = useState(50);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const canRead = useMemo(() => {
    if (!session) return false;
    const roles = session.user.roles;
    return roles.some((r) => ['owner', 'admin', 'manager', 'accountant', 'auditor', 'procurement'].includes(r));
  }, [session]);

  useEffect(() => {
    if (!session || !canRead) return;
    // /warehouses is a paged ListDto ({ items: [...] }), not a bare array —
    // .map on the DTO itself is the purchasing-pages crash class from b609b7a
    apiFetch<ListDto<WarehouseRow>>('/warehouses', { token: session.accessToken })
      .then((res) => setWarehouses(res.items))
      .catch(() => setWarehouses([])); // warehouse:read is optional for the forecast page
  }, [session, canRead]);

  const load = useCallback(async (token: string) => {
    setBusy(true);
    try {
      const params = qs({
        ...(warehouseId ? { warehouseId } : {}),
        windowDays: String(windowDays),
        horizonDays: String(horizonDays),
        serviceLevel: String(serviceLevel),
        maxProducts: String(maxProducts),
        ...(search.trim() ? { search: search.trim() } : {}),
        ...(minTotalDemand.trim() && Number(minTotalDemand) > 0 ? { minTotalDemand: minTotalDemand.trim() } : {}),
      });
      const r = await apiFetch<ForecastReport>(`/intelligence/demand-forecast${params}`, { token });
      setReport(r);
      setSelected((sel) => (sel && r.items.some((i) => i.productId === sel) ? sel : null));
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setLoading(false);
      setBusy(false);
    }
  }, [warehouseId, windowDays, horizonDays, serviceLevel, search, minTotalDemand, maxProducts]);

  useEffect(() => {
    if (session && canRead) void load(session.accessToken);
  }, [session, canRead, load]);

  const items = report?.items ?? [];
  const summary = useMemo(() => {
    const ok = items.filter((i) => i.forecast.status === 'ok');
    const reliable = ok.filter((i) => i.backtest.status === 'ok' && i.backtest.summary.wape <= 0.3).length;
    const stockoutRisk = ok.filter(
      (i) => hasRecommendation(i.recommendation) && i.recommendation.stockoutProbability >= 0.5,
    ).length;
    const reorderNow = ok.filter((i) => hasOrderUpTo(i.orderUpTo) && i.orderUpTo.recommendedOrderQuantity > 0).length;
    const wapeItems = ok.filter((i) => i.backtest.status === 'ok');
    const avgWape = wapeItems.length > 0
      ? wapeItems.reduce((s, i) => s + i.backtest.summary.wape, 0) / wapeItems.length
      : null;
    return { okCount: ok.length, reliable, stockoutRisk, reorderNow, avgWape };
  }, [items]);

  function exportCsv() {
    if (!report) return;
    const head = [
      'product_code', 'product_name', 'on_hand_base', 'unit_cost', 'model', 'mean_daily_demand',
      'backtest_mae', 'backtest_wape', 'backtest_bias', 'backtest_coverage', 'stockout_probability',
      'overstock_probability', 'safety_stock', 'reorder_point', 'days_of_supply', 'lead_time_p90',
      'recommended_order_qty', 'recommended_order_value', 'on_hand_value', 'status', 'reason',
    ];
    const lines = [head.join(',')];
    for (const i of report.items) {
      const rec = hasRecommendation(i.recommendation) ? i.recommendation : null;
      const out = hasOrderUpTo(i.orderUpTo) ? i.orderUpTo : null;
      lines.push([
        i.productCode, i.productName, i.onHandBase, i.unitCost, i.forecast.status === 'ok' ? i.forecast.model : '',
        i.forecast.status === 'ok' ? i.forecast.meanDailyDemand.toFixed(4) : '',
        i.backtest.status === 'ok' ? i.backtest.summary.mae.toFixed(4) : '',
        i.backtest.status === 'ok' ? i.backtest.summary.wape.toFixed(4) : '',
        i.backtest.status === 'ok' ? i.backtest.summary.bias.toFixed(4) : '',
        i.backtest.status === 'ok' ? i.backtest.summary.coverage.toFixed(4) : '',
        rec ? rec.stockoutProbability.toFixed(4) : '',
        rec && rec.overstockProbability != null ? rec.overstockProbability.toFixed(4) : '',
        rec ? rec.safetyStock.toFixed(2) : '',
        rec ? rec.reorderPoint.toFixed(2) : '',
        rec && rec.daysOfSupply != null ? rec.daysOfSupply.toFixed(2) : '',
        i.leadTime.p90 != null ? i.leadTime.p90.toFixed(2) : '',
        out ? out.recommendedOrderQuantity : '',
        out && out.recommendedOrderValue != null ? out.recommendedOrderValue.toFixed(4) : '',
        out && out.onHandValue != null ? out.onHandValue.toFixed(4) : '',
        i.forecast.status, i.forecast.status === 'insufficient' ? i.forecast.reason ?? '' : '',
      ].map(csvEscape).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `demand-forecast-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (!session) return <p className="muted">Sign in first.</p>;
  if (!canRead) return <p className="muted">You do not have permission to view forecasting intelligence.</p>;

  const selectedItems = items.find((i) => i.productId === selected) ?? null;

  return (
    <div>
      <div className="page-head">
        <h1>Demand Forecast</h1>
        <button className="btn" disabled={!report || busy} onClick={exportCsv}>Export CSV</button>
      </div>
      <p className="muted">
        Probabilistic demand forecasts from real posted invoice history (Phase 7b engine {report ? `v${report.engineVersion}` : ''}).
        Confidence intervals are empirical prediction intervals; accuracy comes from rolling-origin backtests.
        Everything on this page is advisory — nothing here creates purchase orders.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}

      <section className="card">
        <div className="form-row">
          <label>Warehouse{' '}
            <select className="input" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              <option value="">All warehouses</option>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>{w.code ? `${w.code} · ${w.name}` : w.name}</option>
              ))}
            </select>
          </label>
          <label>History window{' '}
            <select className="input" value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value))}>
              {WINDOW_CHOICES.map((d) => <option key={d} value={d}>{d} days</option>)}
            </select>
          </label>
          <label>Horizon{' '}
            <select className="input" value={horizonDays} onChange={(e) => setHorizonDays(Number(e.target.value))}>
              {HORIZON_CHOICES.map((d) => <option key={d} value={d}>{d} days</option>)}
            </select>
          </label>
          <label>Service level{' '}
            <select className="input" value={serviceLevel} onChange={(e) => setServiceLevel(Number(e.target.value))}>
              {SERVICE_CHOICES.map((s) => <option key={s} value={s}>{(s * 100).toFixed(0)}%</option>)}
            </select>
          </label>
        </div>
        <div className="form-row">
          <label>Search{' '}
            <input
              className="input"
              type="search"
              placeholder="product code or name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label>Min window demand{' '}
            <input
              className="input"
              type="number"
              min={0}
              placeholder="base units"
              value={minTotalDemand}
              onChange={(e) => setMinTotalDemand(e.target.value)}
            />
          </label>
          <label>Max products{' '}
            <select className="input" value={maxProducts} onChange={(e) => setMaxProducts(Number(e.target.value))}>
              {[25, 50, 100, 200].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <label>&nbsp;<button className="btn btn-primary" disabled={busy} onClick={() => session && void load(session.accessToken)}>Apply</button></label>
        </div>
      </section>

      {loading && <p className="muted">Loading forecast…</p>}

      {report && (
        <>
          <section className="stat-grid" style={{ marginTop: 'var(--idp-space-4)' }}>
            <div className="card stat-card">
              <span className="stat-label">Products forecasted</span>
              <span className="stat-value">{report.productsConsidered}</span>
              <span className="stat-sub">{summary.okCount} with sufficient data</span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Mean backtest WAPE</span>
              <span className="stat-value">{summary.avgWape == null ? '—' : pct(summary.avgWape)}</span>
              <span className="stat-sub">{summary.reliable} products at ≤30% WAPE</span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Elevated stockout risk</span>
              <span className="stat-value">{summary.stockoutRisk}</span>
              <span className="stat-sub">stockout probability ≥ 50%</span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Recommended reorder value</span>
              <span className="stat-value">{cedis(report.investment.recommendedOrderValue)}</span>
              <span className="stat-sub">
                on-hand stock {cedis(report.investment.onHandValue)} · {report.investment.productsWithoutCost} products without cost data
              </span>
            </div>
          </section>

          <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
            <h2>Products</h2>
            {items.length === 0 ? (
              <p className="muted">No products with recorded demand in this window. Adjust the filters or record sales first.</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th className="num">On hand</th>
                      <th className="num">Mean daily</th>
                      <th>Model</th>
                      <th className="num">WAPE</th>
                      <th className="num">Stockout</th>
                      <th className="num">Overstock</th>
                      <th className="num">Safety stock</th>
                      <th className="num">Reorder point</th>
                      <th className="num">Order qty</th>
                      <th className="num">Days of supply</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((i) => {
                      const rec = hasRecommendation(i.recommendation) ? i.recommendation : null;
                      const out = hasOrderUpTo(i.orderUpTo) ? i.orderUpTo : null;
                      const insufficient = i.forecast.status !== 'ok';
                      return (
                        <tr
                          key={i.productId}
                          onClick={() => setSelected(i.productId === selected ? null : i.productId)}
                          style={{ cursor: 'pointer' }}
                          className={selected === i.productId ? 'row-selected' : undefined}
                        >
                          <td>
                            <strong>{i.productCode}</strong>
                            <br />
                            <span className="muted">{i.productName}</span>
                          </td>
                          <td className="num">{num(i.onHandBase)}</td>
                          <td className="num">{i.forecast.status === 'ok' ? num(i.forecast.meanDailyDemand) : '—'}</td>
                          <td>{i.forecast.status === 'ok' ? i.forecast.model : '—'}</td>
                          <td className="num">{i.backtest.status === 'ok' ? pct(i.backtest.summary.wape) : '—'}</td>
                          <td className="num">{rec ? pct(rec.stockoutProbability) : '—'}</td>
                          <td className="num">{rec ? pct(rec.overstockProbability) : '—'}</td>
                          <td className="num">{rec ? num(rec.safetyStock) : '—'}</td>
                          <td className="num">{rec ? num(rec.reorderPoint) : '—'}</td>
                          <td className="num">{out ? num(out.recommendedOrderQuantity) : '—'}</td>
                          <td className="num">{rec && rec.daysOfSupply != null ? num(rec.daysOfSupply) : '—'}</td>
                          <td>
                            {insufficient ? (
                              <span className="sev-badge sev-warning" title={i.forecast.reason}>insufficient data</span>
                            ) : rec && rec.stockoutProbability >= 0.5 ? (
                              <span className="sev-badge sev-critical">stockout risk</span>
                            ) : out && out.recommendedOrderQuantity > 0 ? (
                              <span className="sev-badge sev-info">reorder suggested</span>
                            ) : (
                              <span className="sev-badge sev-info">healthy</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted">Click a row to drill down into its history, forecast and evidence.</p>
          </section>

          {selectedItems && (
            <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
              <h2>{selectedItems.productCode} — {selectedItems.productName}</h2>
              {selectedItems.forecast.status === 'ok' ? (
                <ForecastChart
                  historyLabels={report.historyDates}
                  history={selectedItems.history}
                  horizonLabels={report.horizonDates}
                  point={selectedItems.forecast.point}
                  lower={selectedItems.forecast.interval.map((iv) => iv.lower)}
                  upper={selectedItems.forecast.interval.map((iv) => iv.upper)}
                  ariaLabel={`Demand history and ${report.horizonDays}-day forecast for ${selectedItems.productName}`}
                />
              ) : (
                <p className="sev-badge sev-warning">
                  Insufficient data: {selectedItems.forecast.reason ?? 'not enough demand history to forecast'}
                </p>
              )}

              {selectedItems.forecast.status === 'ok' && (
                <div className="detail-grid">
                  <div>
                    <h3>Model</h3>
                    <p><strong>{selectedItems.forecast.model}</strong></p>
                    <p className="muted">{selectedItems.forecast.modelRationale}</p>
                    <p className="muted">
                      {selectedItems.forecast.observations} observations · {selectedItems.forecast.demandDays} days with demand
                    </p>
                  </div>
                  <div>
                    <h3>Accuracy</h3>
                    {selectedItems.backtest.status === 'ok' ? (
                      <table className="table">
                        <thead><tr><th>Metric</th><th className="num">Value</th></tr></thead>
                        <tbody>
                          <tr><td>Backtest MAE</td><td className="num">{selectedItems.backtest.summary.mae.toFixed(3)}</td></tr>
                          <tr><td>Backtest WAPE</td><td className="num">{pct(selectedItems.backtest.summary.wape)}</td></tr>
                          <tr><td>Forecast bias</td><td className="num">{selectedItems.backtest.summary.bias.toFixed(3)}</td></tr>
                          <tr><td>Interval coverage</td><td className="num">{pct(selectedItems.backtest.summary.coverage)}</td></tr>
                        </tbody>
                      </table>
                    ) : (
                      <p className="muted">{selectedItems.backtest.reason ?? 'Insufficient history for backtesting.'}</p>
                    )}
                  </div>
                  <div>
                    <h3>Baseline comparison</h3>
                    <table className="table">
                      <thead><tr><th>Baseline</th><th className="num">MAE</th><th className="num">WAPE</th></tr></thead>
                      <tbody>
                        {selectedItems.baselines.map((b) => (
                          <tr key={b.baseline}>
                            <td>{b.baseline}</td>
                            <td className="num">{b.mae.toFixed(3)}</td>
                            <td className="num">{pct(b.wape)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div>
                    <h3>Supplier lead time</h3>
                    {selectedItems.leadTime.samples > 0 ? (
                      <table className="table">
                        <tbody>
                          <tr><td>Samples</td><td className="num">{selectedItems.leadTime.samples}</td></tr>
                          <tr><td>P50</td><td className="num">{num(selectedItems.leadTime.p50)} days</td></tr>
                          <tr><td>P90</td><td className="num">{num(selectedItems.leadTime.p90)} days</td></tr>
                          <tr><td>Mean</td><td className="num">{num(selectedItems.leadTime.mean)} days</td></tr>
                          <tr><td>Std dev</td><td className="num">{num(selectedItems.leadTime.sigma)} days</td></tr>
                        </tbody>
                      </table>
                    ) : (
                      <p className="muted">No completed supplier receipts for this product yet — the engine falls back to an assumed 7-day lead time and says so.</p>
                    )}
                  </div>
                  <div>
                    <h3>Replenishment recommendation</h3>
                    {hasRecommendation(selectedItems.recommendation) ? (
                      <>
                        <table className="table">
                          <tbody>
                            <tr><td>Safety stock</td><td className="num">{num(selectedItems.recommendation.safetyStock)}</td></tr>
                            <tr><td>Reorder point</td><td className="num">{num(selectedItems.recommendation.reorderPoint)}</td></tr>
                            <tr><td>Order-up-to level</td><td className="num">{hasOrderUpTo(selectedItems.orderUpTo) ? num(selectedItems.orderUpTo.orderUpToLevel) : '—'}</td></tr>
                            <tr><td>Recommended order qty</td><td className="num">{hasOrderUpTo(selectedItems.orderUpTo) ? num(selectedItems.orderUpTo.recommendedOrderQuantity) : '—'}</td></tr>
                            <tr><td>Recommended order value</td><td className="num">{hasOrderUpTo(selectedItems.orderUpTo) ? cedis(selectedItems.orderUpTo.recommendedOrderValue) : '—'}</td></tr>
                            <tr><td>Open PO / in transit</td><td className="num">{num(selectedItems.recommendation.openPurchaseOrderQuantity)} / {num(selectedItems.recommendation.stockInTransitQuantity)}</td></tr>
                            <tr><td>Stockout probability</td><td className="num">{pct(selectedItems.recommendation.stockoutProbability)}</td></tr>
                            <tr><td>Overstock probability</td><td className="num">{pct(selectedItems.recommendation.overstockProbability)}</td></tr>
                          </tbody>
                        </table>
                        <p className="muted">{selectedItems.recommendation.explanation}</p>
                        {hasOrderUpTo(selectedItems.orderUpTo) && (
                          <p className="muted">{selectedItems.orderUpTo.explanation}</p>
                        )}
                      </>
                    ) : (
                      <p className="muted">{selectedItems.recommendation.reason}</p>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
