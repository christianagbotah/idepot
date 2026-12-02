'use client';

/**
 * Directive 010 Priority 3 — financial intelligence dashboard.
 * Credit risk, AR aging, cash-flow projection, working capital, sales
 * anomalies, segmentation, collection priorities, reconciliation
 * suggestions, profitability and count priorities — ALL read-only
 * advisory views over the real ledger. Nothing on this page posts,
 * allocates or writes off anything.
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from '../../../../lib/session';
import { apiFetch, apiErrorMessage, qs } from '../../../../lib/api';

const cedis = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? '—' : `₵ ${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(1)}%`;

const RISK_CLASS: Record<string, string> = {
  high: 'sev-critical',
  medium: 'sev-warning',
  low: 'sev-info',
  insufficient: 'sev-info',
};
const ACTION_LABEL: Record<string, string> = {
  send_statement: 'Send statement',
  payment_reminder: 'Payment reminder',
  escalate_and_hold: 'Escalate & hold',
};

interface CreditRiskRow {
  customerId: string;
  customerName: string;
  openBalance: number;
  openInvoiceCount: number;
  overdueBalance: number;
  overdueInvoiceCount: number;
  onTimeRate: number | null;
  latePaymentProbability: number | null;
  riskScore: number;
  riskBand: string;
  explanation: string;
}
interface Aging { current: number; days1_30: number; days31_60: number; days61_90: number; over90: number; total: number }
interface CashWeek { label: string; from: string; to: string; inflow: number; outflow: number; net: number; closing: number | null }
interface Overview {
  generatedAt: string;
  horizonWeeks: number;
  creditRisk: CreditRiskRow[];
  receivablesAging: Aging;
  cashFlow: {
    weeks: CashWeek[];
    openingCash: number | null;
    projectedClosing: number | null;
    lowCashDate: string | null;
    totalInflow: number;
    totalOutflow: number;
    explanation: string;
  };
  workingCapital: { dsoDays: number | null; dpoDays: number | null; dioDays: number | null; cashConversionCycleDays: number | null; explanation: string };
  salesAnomalies: { anomalies: Array<{ date: string; value: number; zScore: number; direction: string }>; explanation: string; points: number };
  segmentation: { counts: Record<string, number>; topBySpend: Array<{ customerId: string; customerName: string; segment: string; spend: number }> };
  runId: string | null;
}
interface ReceivableRow {
  invoiceId: string; customerId: string; customerName: string; amountOpen: number;
  daysPastTerms: number; priorityScore: number; recommendedAction: string; explanation: string;
}
interface ReconciliationSuggestion {
  paymentId: string; paymentCode: string; amount: number;
  matches: Array<{ invoiceId: string; invoiceCode: string; amountOpen: number; confidence: number; explanation: string }>;
  explanation: string;
}
interface ProfitRow {
  productId: string; productCode: string; productName: string; revenue: number;
  grossMargin: number; marginPct: number | null; marginTrend: string; explanation: string;
}
interface CountRow { productId: string; productCode: string; productName: string; priorityScore: number; suggestedCadence: string; explanation: string }

const TREND_CLASS: Record<string, string> = {
  improving: 'sev-info',
  eroding: 'sev-critical',
  stable: 'sev-info',
  insufficient: 'sev-warning',
};

export default function FinancialIntelligencePage() {
  const session = useSession();
  const [tab, setTab] = useState<'overview' | 'collections' | 'reconciliation' | 'profitability' | 'counts'>('overview');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [receivables, setReceivables] = useState<ReceivableRow[]>([]);
  const [reconciliation, setReconciliation] = useState<ReconciliationSuggestion[]>([]);
  const [profitability, setProfitability] = useState<ProfitRow[]>([]);
  const [counts, setCounts] = useState<CountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [windowDays, setWindowDays] = useState(90);
  const [openCustomer, setOpenCustomer] = useState<string | null>(null);

  const canRead = useMemo(() => {
    if (!session) return false;
    return session.user.roles.some((r) => ['owner', 'admin', 'manager', 'accountant', 'auditor'].includes(r));
  }, [session]);

  const load = useCallback(async (token: string) => {
    setBusy(true);
    try {
      const q = qs({ windowDays: String(windowDays) });
      const [ov, rec, recon, prof, cnt] = await Promise.all([
        apiFetch<Overview>(`/intelligence/financial/overview${q}`, { token }),
        apiFetch<{ items: ReceivableRow[] }>('/intelligence/financial/receivables', { token }),
        apiFetch<{ suggestions: ReconciliationSuggestion[] }>('/intelligence/financial/reconciliation', { token }),
        apiFetch<{ rows: ProfitRow[] }>(`/intelligence/financial/profitability${q}`, { token }),
        apiFetch<{ items: CountRow[] }>('/intelligence/financial/stock-counts', { token }),
      ]);
      setOverview(ov);
      setReceivables(rec.items);
      setReconciliation(recon.suggestions);
      setProfitability(prof.rows);
      setCounts(cnt.items);
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setLoading(false);
      setBusy(false);
    }
  }, [windowDays]);

  useEffect(() => {
    if (session && canRead) void load(session.accessToken);
  }, [session, canRead, load]);

  if (!session) return <p className="muted">Sign in first.</p>;
  if (!canRead) return <p className="muted">You do not have permission to view financial intelligence.</p>;

  const aging = overview?.receivablesAging;

  return (
    <div>
      <div className="page-head">
        <h1>Financial Intelligence</h1>
        <label>
          Window{' '}
          <select className="input" value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value))}>
            {[60, 90, 180, 365].map((d) => <option key={d} value={d}>{d} days</option>)}
          </select>
        </label>
        <button className="btn" disabled={busy} onClick={() => session && void load(session.accessToken)}>Refresh</button>
      </div>
      <p className="muted">
        READ-ONLY advisory intelligence over the real ledger (Phase 7d). Every score carries its evidence;
        nothing here posts, allocates, writes off or changes financial state.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}

      <div className="form-row">
        {(['overview', 'collections', 'reconciliation', 'profitability', 'counts'] as const).map((t) => (
          <button key={t} className={tab === t ? 'btn btn-primary' : 'btn'} onClick={() => setTab(t)}>
            {t === 'overview' ? 'Overview' : t === 'collections' ? 'Collections' : t === 'reconciliation' ? 'Reconciliation' : t === 'profitability' ? 'Profitability' : 'Count priorities'}
          </button>
        ))}
      </div>

      {loading && <p className="muted">Loading financial intelligence…</p>}

      {tab === 'overview' && overview && (
        <>
          <section className="stat-grid" style={{ marginTop: 'var(--idp-space-4)' }}>
            <div className="card stat-card">
              <span className="stat-label">Open receivables</span>
              <span className="stat-value">{cedis(aging?.total ?? 0)}</span>
              <span className="stat-sub">{cedis(aging?.over90 ?? 0)} over 90 days past terms</span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Projected cash ({overview.horizonWeeks} weeks)</span>
              <span className="stat-value">{cedis(overview.cashFlow.projectedClosing)}</span>
              <span className="stat-sub">
                {overview.cashFlow.lowCashDate
                  ? `below buffer from ${overview.cashFlow.lowCashDate}`
                  : 'no buffer breach projected'}
              </span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Cash conversion cycle</span>
              <span className="stat-value">
                {overview.workingCapital.cashConversionCycleDays == null ? '—' : `${overview.workingCapital.cashConversionCycleDays.toFixed(0)} d`}
              </span>
              <span className="stat-sub">
                DSO {overview.workingCapital.dsoDays?.toFixed(0) ?? '—'} · DPO {overview.workingCapital.dpoDays?.toFixed(0) ?? '—'} · DIO {overview.workingCapital.dioDays?.toFixed(0) ?? '—'}
              </span>
            </div>
            <div className="card stat-card">
              <span className="stat-label">Sales anomalies</span>
              <span className="stat-value">{overview.salesAnomalies.anomalies.length}</span>
              <span className="stat-sub">over {overview.salesAnomalies.points} days · robust z-score</span>
            </div>
          </section>

          <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
            <h2>Cash-flow projection</h2>
            <p className="muted">{overview.cashFlow.explanation}</p>
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr><th>Week</th><th>From</th><th>To</th><th className="num">Inflow</th><th className="num">Outflow</th><th className="num">Net</th><th className="num">Closing</th></tr>
                </thead>
                <tbody>
                  {overview.cashFlow.weeks.map((w) => (
                    <tr key={w.label}>
                      <td>{w.label}</td>
                      <td>{w.from}</td>
                      <td>{w.to}</td>
                      <td className="num">{cedis(w.inflow)}</td>
                      <td className="num">{cedis(w.outflow)}</td>
                      <td className="num">{cedis(w.net)}</td>
                      <td className="num"><strong>{cedis(w.closing)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
            <h2>Customer credit risk & late-payment probability</h2>
            {overview.creditRisk.length === 0 ? (
              <p className="muted">No open receivables — every invoice is settled.</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Customer</th><th className="num">Open</th><th className="num">Overdue</th>
                      <th className="num">On time</th><th className="num">P(late)</th><th className="num">Risk</th><th>Band</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.creditRisk.map((c) => (
                      <Fragment key={c.customerId}>
                        <tr onClick={() => setOpenCustomer(openCustomer === c.customerId ? null : c.customerId)} style={{ cursor: 'pointer' }}>
                          <td><strong>{c.customerName}</strong></td>
                          <td className="num">{cedis(c.openBalance)}</td>
                          <td className="num">{cedis(c.overdueBalance)}</td>
                          <td className="num">{c.onTimeRate != null ? pct(c.onTimeRate * 100) : '—'}</td>
                          <td className="num">{c.latePaymentProbability != null ? pct(c.latePaymentProbability * 100) : '—'}</td>
                          <td className="num">{c.riskScore.toFixed(1)}</td>
                          <td><span className={`sev-badge ${RISK_CLASS[c.riskBand] ?? 'sev-info'}`}>{c.riskBand}</span></td>
                        </tr>
                        {openCustomer === c.customerId && (
                          <tr>
                            <td colSpan={7}><p className="muted">{c.explanation}</p></td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
            <h2>Sales anomalies</h2>
            <p className="muted">{overview.salesAnomalies.explanation}</p>
            {overview.salesAnomalies.anomalies.length === 0 ? (
              <p className="muted">No flagged days.</p>
            ) : (
              <table className="table">
                <thead><tr><th>Date</th><th className="num">Total</th><th className="num">z-score</th><th>Direction</th></tr></thead>
                <tbody>
                  {overview.salesAnomalies.anomalies.map((a) => (
                    <tr key={a.date}>
                      <td>{a.date}</td>
                      <td className="num">{cedis(a.value)}</td>
                      <td className="num">{a.zScore}</td>
                      <td><span className={`sev-badge ${a.direction === 'high' ? 'sev-warning' : 'sev-critical'}`}>{a.direction}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
            <h2>Customer segments (trailing 12 months)</h2>
            <p className="muted">
              {Object.entries(overview.segmentation.counts).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'no customers yet'}
            </p>
            <table className="table">
              <thead><tr><th>Customer</th><th>Segment</th><th className="num">Spend</th></tr></thead>
              <tbody>
                {overview.segmentation.topBySpend.map((s) => (
                  <tr key={s.customerId}>
                    <td>{s.customerName}</td>
                    <td><span className="sev-badge sev-info">{s.segment}</span></td>
                    <td className="num">{cedis(s.spend)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {tab === 'collections' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Collections priority</h2>
          {receivables.length === 0 ? (
            <p className="muted">Nothing to collect — no open receivables.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr><th>Customer</th><th className="num">Open</th><th className="num">Days past terms</th><th className="num">Priority</th><th>Recommended action</th></tr>
                </thead>
                <tbody>
                  {receivables.map((r) => (
                    <tr key={r.invoiceId}>
                      <td><strong>{r.customerName}</strong><br /><span className="muted">{r.explanation}</span></td>
                      <td className="num">{cedis(r.amountOpen)}</td>
                      <td className="num">{r.daysPastTerms}</td>
                      <td className="num">{r.priorityScore.toFixed(2)}</td>
                      <td><span className={`sev-badge ${r.recommendedAction === 'escalate_and_hold' ? 'sev-critical' : r.recommendedAction === 'payment_reminder' ? 'sev-warning' : 'sev-info'}`}>{ACTION_LABEL[r.recommendedAction] ?? r.recommendedAction}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {tab === 'reconciliation' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Payment reconciliation suggestions</h2>
          {reconciliation.length === 0 ? (
            <p className="muted">No partially-applied payments awaiting reconciliation.</p>
          ) : (
            <>
              {reconciliation.map((s) => (
                <div key={s.paymentId} className="card" style={{ marginTop: 'var(--idp-space-3)' }}>
                  <h3>{s.paymentCode} — {cedis(s.amount)}</h3>
                  <p className="muted">{s.explanation}</p>
                  {s.matches.length > 0 && (
                    <table className="table">
                      <thead><tr><th>Invoice</th><th className="num">Open</th><th className="num">Confidence</th><th>Evidence</th></tr></thead>
                      <tbody>
                        {s.matches.map((m) => (
                          <tr key={m.invoiceId}>
                            <td>{m.invoiceCode}</td>
                            <td className="num">{cedis(m.amountOpen)}</td>
                            <td className="num">{m.confidence}</td>
                            <td><span className="muted">{m.explanation}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              ))}
              <p className="muted">Allocation itself happens on the payments screen with full audit — never automatically.</p>
            </>
          )}
        </section>
      )}

      {tab === 'profitability' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Product profitability (posted invoice lines vs recorded cost)</h2>
          {profitability.length === 0 ? (
            <p className="muted">No posted sales in the window.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr><th>Product</th><th className="num">Revenue</th><th className="num">Gross margin</th><th className="num">Margin %</th><th>Trend</th></tr>
                </thead>
                <tbody>
                  {profitability.map((p) => (
                    <tr key={p.productId}>
                      <td><strong>{p.productCode}</strong><br /><span className="muted">{p.productName}</span></td>
                      <td className="num">{cedis(p.revenue)}</td>
                      <td className="num">{cedis(p.grossMargin)}</td>
                      <td className="num">{pct(p.marginPct)}</td>
                      <td><span className={`sev-badge ${TREND_CLASS[p.marginTrend] ?? 'sev-info'}`}>{p.marginTrend}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {tab === 'counts' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Stock-count priorities</h2>
          {counts.length === 0 ? (
            <p className="muted">No stock on hand to count.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr><th>Product</th><th className="num">Priority</th><th>Cadence</th><th>Evidence</th></tr>
                </thead>
                <tbody>
                  {counts.slice(0, 50).map((c) => (
                    <tr key={c.productId}>
                      <td><strong>{c.productCode}</strong><br /><span className="muted">{c.productName}</span></td>
                      <td className="num">{c.priorityScore.toFixed(1)}</td>
                      <td><span className={`sev-badge ${c.suggestedCadence === 'weekly' ? 'sev-critical' : c.suggestedCadence === 'monthly' ? 'sev-warning' : 'sev-info'}`}>{c.suggestedCadence}</span></td>
                      <td><span className="muted">{c.explanation}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
