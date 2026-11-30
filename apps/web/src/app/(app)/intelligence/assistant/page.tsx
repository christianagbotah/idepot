'use client';

/**
 * Directive 010 Priority 4 — conversational AI assistant UI.
 * Chat over the FIXED intent catalog (every answer carries its evidence:
 * intent, permission, provider, rows used), the daily management
 * briefing, and OCR-assisted supplier invoice extraction that produces a
 * REVIEW DRAFT for manual entry — never an automatic posting.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from '../../../../lib/session';
import { apiFetch, apiErrorMessage } from '../../../../lib/api';

interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  evidence?: string;
}

interface Capabilities {
  intents: Array<{ intent: string; permission: string | null; example: string }>;
  provider: { id: string; model: string; configured: boolean };
  limits: { perMinute: number; perDay: number };
}

interface ParsedDraft {
  supplierHint: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  totalHint: number | null;
  lines: Array<{ description: string; quantity: number | null; unitPrice: number | null; lineTotal: number | null }>;
  warnings: string[];
}

const cedis = (v: number | null): string =>
  v == null ? '—' : `₵ ${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function AssistantPage() {
  const session = useSession();
  const [tab, setTab] = useState<'chat' | 'briefing' | 'extract'>('chat');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [question, setQuestion] = useState('');
  const [briefing, setBriefing] = useState<string | null>(null);
  const [invoiceText, setInvoiceText] = useState('');
  const [draft, setDraft] = useState<ParsedDraft | null>(null);
  const [extractSource, setExtractSource] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const threadRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!session) return;
    apiFetch<Capabilities>('/intelligence/assistant/capabilities', { token: session.accessToken })
      .then(setCapabilities)
      .catch(() => setCapabilities(null));
  }, [session]);

  useEffect(() => {
    threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight });
  }, [messages]);

  const ask = useCallback(async (q: string) => {
    if (!session || !q.trim()) return;
    setMessages((m) => [...m, { role: 'user', text: q }]);
    setQuestion('');
    setBusy(true);
    try {
      const r = await apiFetch<{ intent: string; answer: string; evidence: { intent: string; permissionRequired: string | null; provider: string; model: string | null; rowsUsed: number; usage: { inputTokens: number; outputTokens: number } } }>(
        '/intelligence/assistant/query',
        { method: 'POST', body: { question: q.slice(0, 500) }, token: session.accessToken },
      );
      const ev = [
        `intent: ${r.evidence.intent ?? r.intent}`,
        r.evidence.permissionRequired ? `permission: ${r.evidence.permissionRequired}` : null,
        `source: ${r.evidence.model ? `${r.evidence.provider} (${r.evidence.model})` : r.evidence.provider}`,
        `rows used: ${r.evidence.rowsUsed}`,
        r.evidence.usage.inputTokens + r.evidence.usage.outputTokens > 0
          ? `tokens: ${r.evidence.usage.inputTokens}+${r.evidence.usage.outputTokens}`
          : null,
      ]
        .filter(Boolean)
        .join(' · ');
      setMessages((m) => [...m, { role: 'assistant', text: r.answer, evidence: ev }]);
      setError('');
    } catch (err) {
      setMessages((m) => [...m, { role: 'assistant', text: apiErrorMessage(err), evidence: undefined }]);
    } finally {
      setBusy(false);
    }
  }, [session]);

  async function loadBriefing() {
    if (!session) return;
    setBusy(true);
    try {
      const r = await apiFetch<{ briefing: string; generatedAt: string }>('/intelligence/assistant/briefing', { token: session.accessToken });
      setBriefing(`${r.briefing}\n\n— generated ${new Date(r.generatedAt).toLocaleString()}`);
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function extract() {
    if (!session) return;
    setBusy(true);
    setDraft(null);
    try {
      const r = await apiFetch<{ draft: ParsedDraft; source: string }>(
        '/intelligence/assistant/extract-invoice',
        { method: 'POST', body: { text: invoiceText.slice(0, 20000) }, token: session.accessToken },
      );
      setDraft(r.draft);
      setExtractSource(r.source);
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <p className="muted">Sign in first.</p>;
  const canRead = session.user.roles.some((r) => ['owner', 'admin', 'manager', 'accountant', 'auditor', 'procurement'].includes(r));
  if (!canRead) return <p className="muted">You do not have permission to use the assistant.</p>;

  return (
    <div>
      <div className="page-head">
        <h1>AI Assistant</h1>
        {capabilities && (
          <span className="muted">
            provider: {capabilities.provider.configured ? `${capabilities.provider.id} (${capabilities.provider.model})` : 'deterministic (no AI provider configured)'} ·
            limits {capabilities.limits.perMinute}/min, {capabilities.limits.perDay}/day
          </span>
        )}
      </div>
      <p className="muted">
        The assistant answers ONLY from a fixed, permission-checked catalog of questions over your tenant data.
        It never generates SQL, never writes to the ledger, and every answer shows how it was computed.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}

      <div className="form-row">
        {(['chat', 'briefing', 'extract'] as const).map((t) => (
          <button key={t} className={tab === t ? 'btn btn-primary' : 'btn'} onClick={() => setTab(t)}>
            {t === 'chat' ? 'Ask a question' : t === 'briefing' ? 'Daily briefing' : 'Invoice extraction'}
          </button>
        ))}
      </div>

      {tab === 'chat' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <div className="chat-thread" ref={threadRef}>
            {messages.length === 0 && capabilities && (
              <div className="chat-msg assistant">
                <p>Try one of:</p>
                <ul>
                  {capabilities.intents.slice(0, 8).map((i) => (
                    <li key={i.intent}>
                      <button className="btn-sm" onClick={() => void ask(i.example)}>&ldquo;{i.example}&rdquo;</button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`chat-msg ${m.role}`}>
                <p style={{ whiteSpace: 'pre-wrap' }}>{m.text}</p>
                {m.evidence && <p className="chat-evidence">{m.evidence}</p>}
              </div>
            ))}
            {busy && <p className="muted">Thinking…</p>}
          </div>
          <div className="chat-input-row">
            <input
              className="input"
              type="text"
              placeholder="Ask about sales, stock, debts, suppliers, cash, profitability, alerts…"
              value={question}
              maxLength={500}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) void ask(question);
              }}
            />
            <button className="btn btn-primary" disabled={busy || !question.trim()} onClick={() => void ask(question)}>Ask</button>
          </div>
        </section>
      )}

      {tab === 'briefing' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>Daily management briefing</h2>
          <p className="muted">Deterministic summary of sales, receivables, alerts and cash — computed live from your ledger.</p>
          <button className="btn btn-primary" disabled={busy} onClick={() => void loadBriefing()}>Generate briefing</button>
          {briefing && <pre style={{ whiteSpace: 'pre-wrap', marginTop: 'var(--idp-space-4)' }}>{briefing}</pre>}
        </section>
      )}

      {tab === 'extract' && (
        <section className="card" style={{ marginTop: 'var(--idp-space-4)' }}>
          <h2>OCR-assisted supplier invoice extraction</h2>
          <p className="muted">
            Paste the supplier invoice text (OCR output or typed). The deterministic parser builds a REVIEW DRAFT —
            you enter it through the purchasing workflow; nothing is posted automatically. Image input requires a
            configured AI provider; without one, text always works.
          </p>
          <textarea
            className="input"
            rows={8}
            placeholder={'MELCOM SUPPLIES LTD\nInvoice No: MCL-2026-0441\nDate: 15/11/2026\n10 x Rice 5kg 85.00 850.00\nGrand Total: 850.00'}
            value={invoiceText}
            onChange={(e) => setInvoiceText(e.target.value)}
          />
          <div className="form-row">
            <button className="btn btn-primary" disabled={busy || invoiceText.trim().length === 0} onClick={() => void extract()}>
              Extract draft
            </button>
          </div>
          {draft && (
            <div style={{ marginTop: 'var(--idp-space-4)' }}>
              <h3>Review draft ({extractSource})</h3>
              <table className="table">
                <tbody>
                  <tr><td>Supplier hint</td><td>{draft.supplierHint ?? '—'}</td></tr>
                  <tr><td>Invoice number</td><td>{draft.invoiceNumber ?? '—'}</td></tr>
                  <tr><td>Invoice date</td><td>{draft.invoiceDate ?? '—'}</td></tr>
                  <tr><td>Grand total hint</td><td>{cedis(draft.totalHint)}</td></tr>
                </tbody>
              </table>
              <h4>Lines</h4>
              {draft.lines.length === 0 ? (
                <p className="muted">No line items recognized — enter them manually.</p>
              ) : (
                <table className="table">
                  <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Line total</th></tr></thead>
                  <tbody>
                    {draft.lines.map((l, i) => (
                      <tr key={i}>
                        <td>{l.description}</td>
                        <td className="num">{l.quantity ?? '—'}</td>
                        <td className="num">{cedis(l.unitPrice)}</td>
                        <td className="num">{cedis(l.lineTotal)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {draft.warnings.length > 0 && (
                <div>
                  <h4>Warnings</h4>
                  <ul>
                    {draft.warnings.map((w, i) => <li key={i} className="error-text">{w}</li>)}
                  </ul>
                </div>
              )}
              <p className="muted">This draft is NOT saved anywhere yet — create the supplier invoice through Purchasing → Supplier invoices after human verification.</p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
