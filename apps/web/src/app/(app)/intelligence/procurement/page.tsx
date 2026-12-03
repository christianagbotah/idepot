'use client';

/**
 * Directive 010 Priority 2 — procurement intelligence dashboard.
 * Supplier scorecards, purchase price trends and intelligent purchasing
 * recommendations, all computed from real purchasing history (posted
 * goods receipts vs purchase orders). Converting a recommendation into
 * a DRAFT purchase order is a controlled, authorized, audited action —
 * drafts still pass through the normal PO approval lifecycle.
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from '../../../../lib/session';
import { apiFetch, apiErrorMessage, qs } from '../../../../lib/api';
import type { ListDto } from '../../../../lib/types';

type PriceTrend = {
  samples: number;
  first: number | null;
  last: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  changePct: number | null;
  direction: 'rising' | 'falling' | 'stable' | 'insufficient';
  stableBandPct: number;
};

interface SupplierScoreRow {
  supplierId: string;
  supplierName: string;
  supplierCode: string | null;
  deliveries: number;
  meanLeadDays: number | null;
  p50LeadDays: number | null;
  p90LeadDays: number | null;
  leadSigmaDays: number | null;
  onTimeRate: number | null;
  consistency: number | null;
  fillRate: number | null;
  rejectionRate: number | null;
  avgUnitPrice: number | null;
  score: number;
  components: { delivery: number; fill: number; rejection: number; price: number };
  explanation: string;
}

interface SupplierReport {
  generatedAt: string;
  windowDays: number;
  weights: { delivery: number; fill: number; rejection: number; price: number };
  suppliers: SupplierScoreRow[];
  runId: string | null;
}

interface PriceTrendRow {
  productId: string;
  productCode: string;
  productName: string;
  supplierId: string | null;
  supplierName: string | null;
  trend: PriceTrend;
}

interface RecommendationRow {
  productId: string;
  productCode: string;
  productName: string;
  recommendedOrderQuantity: number;
  onHandBase: number;
  unitCost: number | null;
  stockoutProbability: number | null;
  daysOfSupply: number | null;
  urgency: 'urgent' | 'normal';
  explanation: string;
  selection: {
    supplierId: string | null;
    rationale: string;
    runnersUp: string[];
  };
  candidates: Array<{
    supplierId: string;
    supplierName: string;
    score: number;
    p90LeadDays: number | null;
    latestUnitPrice: number | null;
  }>;
}

interface RecommendationReport {
  generatedAt: string;
  items: RecommendationRow[];
  forecastRunId: string | null;
}

interface WarehouseRow { id: string; name: string; code: string | null }

const pct = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`;
const cedis = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? '—' : `₵ ${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const days = (v: number | null | undefined): string => (v == null ? '—' : `${v} d`);

const DIRECTION_CLASS: Record<string, string> = {
  rising: 'sev-critical',
  falling: 'sev-info',
  stable: 'sev-info',
  insufficient: 'sev-warning',
};

function canRead(roles: string[]): boolean {
  return roles.some((r) => ['owner', 'admin', 'manager', 'accountant', 'auditor', 'procurement'].includes(r));
}
function canConvert(roles: string[]): boolean {
  return roles.some((r) => ['owner', 'admin', 'procurement'].includes(r));
}

export default function ProcurementIntelligencePage() {
  const session = useSession();
  const [tab, setTab] = useState<'suppliers' | 'prices' | 'recommendations'>('suppliers');
  const [suppliers, setSuppliers] = useState<SupplierReport | null>(null);
  const [trends, setTrends] = useState<PriceTrendRow[]>([]);
  const [recommendations, setRecommendations] = useState<RecommendationReport | null>(null);
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [windowDays, setWindowDays] = useState(365);
  const [converted, setConverted] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [okMsg, setOkMsg] = useState('');
  const [openSupplier, setOpenSupplier] = useState<string | null>(null);

  const read = useMemo(() => (session ? canRead(session.user.roles) : false), [session]);
  const convertAllowed = useMemo(() => (session ? canConvert(session.user.roles) : false), [session]);

  useEffect(() => {
    if (!session || !convertAllowed) return;
    // /warehouses is a paged ListDto ({ items: [...] }), not a bare array
    apiFetch<ListDto<WarehouseRow>>('/warehouses', { token: session.accessToken })
      .then((res) => setWarehouses(res.items))
      .catch(() => setWarehouses([]));
  }, [session, convertAllowed]);

  const load = useCallback(async (token: string) => {
    setBusy(true);
    try {
      const w = qs({ windowDays: String(windowDays) });
      const [s, t, r] = await Promise.all([
        apiFetch<SupplierReport>(`/intelligence/procurement/suppliers${w}`, { token }),
        apiFetch<{ products: PriceTrendRow[] }>(`/intelligence/procurement/price-trends${w}`, { token }),
        apiFetch<RecommendationReport>('/intelligence/procurement/recommendations', { token }),
      ]);
      setSuppliers(s);
      setTrends(t.products);
      setRecommendations(r);
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setLoading(false);
      setBusy(false);
    }
  }, [windowDays]);

  useEffect(() => {
    if (session && read) void load(session.accessToken);
  }, [session, read, load]);

  async function convert(rec: RecommendationRow) {
    if (!session || !rec.selection.supplierId) return;
    const warehouse = warehouseId || warehouses[0]?.id;
    if (!warehouse) {
      setError('No warehouse available — create a warehouse first.');
      return;
    }
    const chosen = rec.candidates.find((c) => c.supplierId === rec.selection.supplierId);
    const unitPrice = chosen?.latestUnitPrice ?? rec.unitCost;
    if (unitPrice == null || unitPrice <= 0) {
      setError(`No observed purchase price for ${rec.productCode} — record a receipt or enter the price on a manual PO.`);
      return;
    }
    setBusy(true);
    setError('');
    setOkMsg('');
    try {
      const result = await apiFetch<{ purchaseOrder: { id: string; code: string } }>(
        '/intelligence/procurement/convert-to-draft-po',
        {
          method: 'POST',
          body: {
            supplierId: rec.selection.supplierId,
            warehouseId: warehouse,
            lines: [
              {
                productId: rec.productId,
                orderedQuantity: rec.recommendedOrderQuantity.toFixed(6),
                unitPrice: unitPrice.toFixed(4),
                fromRecommendation: true,
              },
            ],
            notes: `Draft from procurement intelligence recommendation (${rec.productCode}, qty ${rec.recommendedOrderQuantity}). ${rec.selection.rationale}`,
          },
          token: session.accessToken,
        },
      );
      setConverted(result.purchaseOrder.id);
      setOkMsg(
        `Draft purchase order ${result.purchaseOrder.code} created from the ${rec.productCode} recommendation — submit and approve it through the normal PO workflow.`,
      );
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <p className="muted">Sign in first.</p>;
  if (!read) return <p className="muted">You do not have permission to view procurement intelligence.</p>;

  const urgent = recommendations?.items.filter((i) => i.urgency === 'urgent') ?? [];
  const normal = recommendations?.items.filter((i) => i.urgency !== 'urgent') ?? [];

  return (
    <div>
      <div className="page-head">
        <h1>Procurement Intelligence</h1>
        <label>
          Window{' '}
          <select className="input" value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value))}>
            {[90, 180, 365, 730].map((d) => <option key={d} value={d}>{d} days</option>)}
          </select>
        </label>
        <button className="btn" disabled={busy} onClick={() => session && void load(session.accessToken)}>Refresh</button>
      </div>
      <p className="muted">
        Supplier reliability, price trends and reorder recommendations from REAL purchasing history.
        Scores are advisory; converting a recommendation creates a DRAFT purchase order (never submitted),
        which then follows the normal approval workflow and leaves an audit record.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}
      {okMsg && <p className="ok-text">{okMsg}</p>}
      {okMsg && converted && (
        <p><a href="/purchasing/orders">Open purchase orders →</a></p>
      )}

      <div className="form-row">
        {(['suppliers', 'prices', 'recommendations'] as const).map((t) => (
          <button key={t} className={tab === t ? 'btn btn-primary' : 'btn'} onClick={() => setTab(t)}>
            {t === 'suppliers' ? 'Supplier scorecards' : t === 'prices' ? 'Price trends' : 'Recommendations'}
          </button>
        ))}
      </div>

      {loading && <p className="muted">Loading procurement intelligence…</p>}

      {tab === 'suppliers' && suppliers && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Supplier scorecards</h2>
          {suppliers.suppliers.length === 0 ? (
            <p className="muted">
              No supplier has delivered goods in the selected window — scorecards appear after posted goods receipts exist.
            </p>
          ) : (
            <>
              <p className="muted">
                Composite = {suppliers.weights.delivery * 100}% delivery · {suppliers.weights.fill * 100}% fill ·{' '}
                {suppliers.weights.rejection * 100}% rejection · {suppliers.weights.price * 100}% price competitiveness (peer-relative).
              </p>
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Supplier</th>
                      <th className="num">Score</th>
                      <th className="num">Deliveries</th>
                      <th className="num">On time</th>
                      <th className="num">Lead P50</th>
                      <th className="num">Lead P90</th>
                      <th className="num">σ days</th>
                      <th className="num">Fill</th>
                      <th className="num">Rejected</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {suppliers.suppliers.map((s) => (
                      <Fragment key={s.supplierId}>
                        <tr
                          onClick={() => setOpenSupplier(openSupplier === s.supplierId ? null : s.supplierId)}
                          style={{ cursor: 'pointer' }}
                        >
                          <td><strong>{s.supplierName}</strong>{s.supplierCode ? <span className="muted"> · {s.supplierCode}</span> : null}</td>
                          <td className="num"><strong>{s.score.toFixed(1)}</strong></td>
                          <td className="num">{s.deliveries}</td>
                          <td className="num">{s.onTimeRate != null ? pct(s.onTimeRate) : s.consistency != null ? `${(s.consistency * 100).toFixed(0)}% consistency` : '—'}</td>
                          <td className="num">{days(s.p50LeadDays)}</td>
                          <td className="num">{days(s.p90LeadDays)}</td>
                          <td className="num">{s.leadSigmaDays ?? '—'}</td>
                          <td className="num">{pct(s.fillRate)}</td>
                          <td className="num">{pct(s.rejectionRate)}</td>
                          <td><button className="btn-sm">Evidence</button></td>
                        </tr>
                        {openSupplier === s.supplierId && (
                          <tr>
                            <td colSpan={10}>
                              <p>{s.explanation}</p>
                              <table className="table">
                                <thead><tr><th>Component</th><th className="num">Score /100</th></tr></thead>
                                <tbody>
                                  <tr><td>Delivery reliability</td><td className="num">{s.components.delivery.toFixed(1)}</td></tr>
                                  <tr><td>Fill rate</td><td className="num">{s.components.fill.toFixed(1)}</td></tr>
                                  <tr><td>Rejection avoidance</td><td className="num">{s.components.rejection.toFixed(1)}</td></tr>
                                  <tr><td>Price competitiveness</td><td className="num">{s.components.price.toFixed(1)}</td></tr>
                                </tbody>
                              </table>
                              <p className="muted">Average observed unit price across products: {cedis(s.avgUnitPrice)}</p>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}

      {tab === 'prices' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Purchase price trends (observed receipt unit costs)</h2>
          {trends.length === 0 ? (
            <p className="muted">No goods receipts in the selected window.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Supplier</th>
                    <th className="num">Samples</th>
                    <th className="num">First</th>
                    <th className="num">Last</th>
                    <th className="num">Change</th>
                    <th className="num">Min</th>
                    <th className="num">Max</th>
                    <th>Direction</th>
                  </tr>
                </thead>
                <tbody>
                  {trends.map((t) => (
                    <tr key={`${t.productId}-${t.supplierId ?? ''}`}>
                      <td><strong>{t.productCode}</strong><br /><span className="muted">{t.productName}</span></td>
                      <td>{t.supplierName ?? '—'}</td>
                      <td className="num">{t.trend.samples}</td>
                      <td className="num">{cedis(t.trend.first)}</td>
                      <td className="num">{cedis(t.trend.last)}</td>
                      <td className="num">{t.trend.changePct != null ? `${t.trend.changePct.toFixed(1)}%` : '—'}</td>
                      <td className="num">{cedis(t.trend.min)}</td>
                      <td className="num">{cedis(t.trend.max)}</td>
                      <td><span className={`sev-badge ${DIRECTION_CLASS[t.trend.direction]}`}>{t.trend.direction}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {tab === 'recommendations' && recommendations && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Intelligent purchasing recommendations</h2>
          {convertAllowed && (
            <div className="form-row">
              <label>
                Draft-PO warehouse{' '}
                <select className="input" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                  <option value="">Use first warehouse</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>{w.code ? `${w.code} · ${w.name}` : w.name}</option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {recommendations.items.length === 0 ? (
            <p className="muted">
              No reorder recommendations right now — every forecasted product is either sufficiently stocked or has insufficient demand history.
            </p>
          ) : (
            <p className="muted">{urgent.length} urgent · {normal.length} standard. Urgent = stockout probability ≥ 50%.</p>
          )}
          {[...urgent, ...normal].map((rec) => (
            <div key={rec.productId} className="card" style={{ marginTop: 'var(--idp-space-3)' }}>
              <div className="page-head">
                <h3>
                  {rec.productCode} — {rec.productName}{' '}
                  {rec.urgency === 'urgent' && <span className="sev-badge sev-critical">urgent</span>}
                </h3>
                {convertAllowed && rec.selection.supplierId && (
                  <button className="btn btn-primary" disabled={busy} onClick={() => void convert(rec)}>
                    Create draft PO
                  </button>
                )}
              </div>
              <div className="detail-grid">
                <div>
                  <table className="table">
                    <tbody>
                      <tr><td>Recommended order qty</td><td className="num"><strong>{rec.recommendedOrderQuantity}</strong> base units</td></tr>
                      <tr><td>On hand</td><td className="num">{rec.onHandBase}</td></tr>
                      <tr><td>Days of supply</td><td className="num">{rec.daysOfSupply != null ? rec.daysOfSupply.toFixed(1) : '—'}</td></tr>
                      <tr><td>Stockout probability</td><td className="num">{pct(rec.stockoutProbability)}</td></tr>
                      <tr><td>Est. order value</td><td className="num">
                        {cedis((rec.candidates.find((c) => c.supplierId === rec.selection.supplierId)?.latestUnitPrice ?? rec.unitCost) != null
                          ? rec.recommendedOrderQuantity * (rec.candidates.find((c) => c.supplierId === rec.selection.supplierId)?.latestUnitPrice ?? rec.unitCost!)
                          : null)}
                      </td></tr>
                    </tbody>
                  </table>
                  <p className="muted">{rec.explanation}</p>
                </div>
                <div>
                  <h4>Suggested supplier</h4>
                  {rec.selection.supplierId ? (
                    <>
                      <p><strong>{rec.candidates.find((c) => c.supplierId === rec.selection.supplierId)?.supplierName ?? rec.selection.supplierId}</strong></p>
                      <p className="muted">{rec.selection.rationale}</p>
                      <table className="table">
                        <thead><tr><th>Candidate</th><th className="num">Score</th><th className="num">P90 lead</th><th className="num">Last price</th></tr></thead>
                        <tbody>
                          {rec.candidates.map((c) => (
                            <tr key={c.supplierId} style={{ fontWeight: c.supplierId === rec.selection.supplierId ? 700 : 400 }}>
                              <td>{c.supplierName}</td>
                              <td className="num">{c.score.toFixed(1)}</td>
                              <td className="num">{days(c.p90LeadDays)}</td>
                              <td className="num">{cedis(c.latestUnitPrice)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </>
                  ) : (
                    <p className="muted">{rec.selection.rationale}</p>
                  )}
                </div>
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
