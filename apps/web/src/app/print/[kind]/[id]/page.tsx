'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { apiFetch, apiErrorMessage } from '../../../../lib/api';
import { useSession } from '../../../../lib/session';
import {
  a4Page,
  creditNoteThermal,
  invoiceA4Html,
  productLabelThermal,
  proformaInvoiceHtml,
  purchaseOrderHtml,
  quotationHtml,
  receiptThermal,
  statementHtml,
  stockTransferHtml,
  supplierStatementHtml,
  waybillHtml,
  type CreditNoteDto,
  type PrintBranding,
  type ReceiptPayloadDto,
  type ThermalDocument,
} from '@idepot/print-templates';

/**
 * Generic document print view (Directive 009 Priority 3).
 *
 * Fetches the AUTHORITATIVE print payload from GET /print/:kind/:id and
 * renders it with the @idepot/print-templates template for that kind —
 * the page lays out, it never computes money.
 *
 * - A4 kinds render the template's complete HTML document in an iframe;
 *   Print / Save-PDF prints that iframe (the browser dialog's
 *   "Save as PDF" IS the PDF export path).
 * - Thermal kinds render the template's ThermalDocument as 80mm markup.
 * - Reprints show the audit evidence banner (who printed before, when)
 *   and the reprint notice is part of the printed output itself.
 */

interface PrintPayload {
  kind: string;
  format: 'a4' | 'thermal';
  businessName: string;
  branding: PrintBranding;
  reprint: boolean;
  reprintEvidence: { previousPrints: number; lastPrintedAt: string; lastPrintedBy: string | null } | null;
  model: unknown;
}

/** thermal-document renderer (80mm receipt/label/credit-note) */
function ThermalView({ doc, reprintNotice }: { doc: ThermalDocument; reprintNotice: string | null }) {
  return (
    <div className="receipt print-thermal">
      <div className="receipt-head">
        {doc.headerLines.map((h, i) => (
          <div key={i}>{h}</div>
        ))}
        <div style={{ fontWeight: 700 }}>{doc.title}</div>
      </div>
      <table className="receipt-lines">
        <tbody>
          {doc.rows.map((r, i) => (
            <tr key={i} style={r.strong ? { fontWeight: 700 } : undefined}>
              <td>{r.label}</td>
              <td style={{ textAlign: 'right' }}>{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {doc.blocks.map((b, i) => (
        <div key={i} className="receipt-totals" style={{ marginTop: 8 }}>
          {b.heading ? <div style={{ fontWeight: 700 }}>{b.heading}</div> : null}
          {b.lines.map((l, j) => (
            <div key={j}>{l}</div>
          ))}
        </div>
      ))}
      <div className="receipt-totals" style={{ marginTop: 8, fontSize: '0.85em' }}>
        {reprintNotice ? <div style={{ fontWeight: 700 }}>{reprintNotice}</div> : null}
        {doc.footerLines.map((f, i) => (
          <div key={i}>{f}</div>
        ))}
      </div>
    </div>
  );
}

export default function PrintDocumentPage() {
  const session = useSession();
  const params = useParams<{ kind: string; id: string }>();
  const search = useSearchParams();
  const asOf = search?.get('asOf') ?? undefined;
  const [payload, setPayload] = useState<PrintPayload | null>(null);
  const [error, setError] = useState('');
  const [layout, setLayout] = useState<'template' | 'a4invoice'>('template');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!session || !params?.kind || !params?.id) return;
    const qs = asOf ? `?asOf=${encodeURIComponent(asOf)}` : '';
    void apiFetch<PrintPayload>(`/print/${params.kind}/${params.id}${qs}`, { token: session.accessToken }).then(
      setPayload,
      (err) => setError(apiErrorMessage(err)),
    );
  }, [session, params?.kind, params?.id, asOf]);

  const reprintNotice = payload?.reprint
    ? `** REPRINT #${(payload.reprintEvidence?.previousPrints ?? 0) + 1} — first printed ${payload.reprintEvidence?.lastPrintedAt ?? ''} by ${payload.reprintEvidence?.lastPrintedBy ?? 'unknown'} — recorded to audit trail **`
    : null;

  const html = useMemo<string | null>(() => {
    if (!payload || payload.format !== 'a4') return null;
    switch (payload.kind) {
      case 'quotation':
        return quotationHtml(payload.model as never);
      case 'proforma':
        return proformaInvoiceHtml(payload.model as never);
      case 'purchase-order':
        return purchaseOrderHtml(payload.model as never);
      case 'customer-statement':
        return statementHtml(payload.model as never);
      case 'supplier-statement':
        return supplierStatementHtml(payload.model as never);
      case 'waybill':
        return waybillHtml(payload.model as never);
      case 'stock-transfer':
        return stockTransferHtml(payload.model as never);
      case 'invoice': {
        const p = payload.model as ReceiptPayloadDto;
        return layout === 'a4invoice'
          ? invoiceA4Html(p)
          : wrapThermalHtml(receiptThermal(p), payload.businessName, reprintNotice);
      }
      default:
        return null;
    }
  }, [payload, layout, reprintNotice]);

  const thermal = useMemo<ThermalDocument | null>(() => {
    if (!payload || payload.format !== 'thermal') return null;
    switch (payload.kind) {
      case 'receipt':
        return receiptThermal(payload.model as never);
      case 'credit-note':
        return creditNoteThermal(payload.model as CreditNoteDto);
      case 'product-label':
        return productLabelThermal(payload.model as never);
      default:
        return null;
    }
  }, [payload]);

  const printIframe = useCallback(() => {
    iframeRef.current?.contentWindow?.focus();
    iframeRef.current?.contentWindow?.print();
  }, []);

  if (error) return <p className="error">{error}</p>;
  if (!payload) return <p className="muted">Loading document…</p>;

  const toggleInvoiceLayout =
    payload.kind === 'invoice' && payload.format === 'a4'
      ? layout === 'a4invoice'
        ? 'Thermal layout'
        : 'A4 invoice layout'
      : null;

  return (
    <div>
      <div className="toolbar print-toolbar no-print">
        {toggleInvoiceLayout ? (
          <button className="btn" type="button" onClick={() => setLayout(layout === 'a4invoice' ? 'template' : 'a4invoice')}>
            {toggleInvoiceLayout}
          </button>
        ) : null}
        {payload.format === 'a4' ? (
          <button className="btn btn-primary" type="button" onClick={printIframe}>
            Print / Save PDF (A4)
          </button>
        ) : (
          <button className="btn btn-primary" type="button" onClick={() => window.print()}>
            Print (80mm thermal)
          </button>
        )}
        {payload.reprint ? (
          <span className="muted" style={{ fontWeight: 700 }}>
            REPRINT — previous print {payload.reprintEvidence?.lastPrintedAt} by {payload.reprintEvidence?.lastPrintedBy} (audit trail updated)
          </span>
        ) : (
          <span className="muted">First print — recorded to audit trail</span>
        )}
      </div>

      {thermal ? (
        <>
          {reprintNotice ? (
            <div className="no-print" style={{ color: '#b00', fontWeight: 700 }}>
              {reprintNotice}
            </div>
          ) : null}
          <ThermalView doc={thermal} reprintNotice={reprintNotice} />
        </>
      ) : null}

      {html ? (
        <iframe
          ref={iframeRef}
          title="print-preview"
          style={{ width: '100%', height: '80vh', border: '1px solid #ccc', background: '#fff' }}
          srcDoc={html}
        />
      ) : null}
    </div>
  );
}

/** receipt-kind thermal fallback rendered as an A4-printable HTML page so
 *  the same payload can go to a thermal printer OR an A4 sheet */
function wrapThermalHtml(doc: ThermalDocument, businessName: string, reprintNotice: string | null): string {
  const rows = doc.rows
    .map(
      (r) =>
        `<tr><td>${r.label}</td><td class="num"${r.strong ? ' style="font-weight:700"' : ''}>${r.value}</td></tr>`,
    )
    .join('');
  return a4Page(
    'RECEIPT',
    businessName,
    `<table><tbody>${rows}</tbody></table>${reprintNotice ? `<p class="note" style="font-weight:700">${reprintNotice}</p>` : ''}`,
  );
}
