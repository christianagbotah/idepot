/**
 * Phase 7e / Directive 010 Priority 4 — conversational assistant core.
 *
 * PURE functions. The assistant answers natural-language questions ONLY
 * through a fixed catalog of intents; every intent maps to ONE
 * parameterized, permission-checked query handler executed by the API.
 * User text NEVER becomes SQL. An optional LLM provider may re-phrase
 * an answer computed by the deterministic engine, but the numbers always
 * come from the handlers.
 */

/* ------------------------------ intent catalog ------------------------------ */

export const ASSISTANT_INTENTS = [
  'sales_summary',
  'top_products',
  'low_stock',
  'stockout_risk',
  'customer_debts',
  'supplier_performance',
  'cash_position',
  'profitability',
  'alerts_summary',
  'invoice_extraction_help',
  'help',
  'unknown',
] as const;

export type AssistantIntent = (typeof ASSISTANT_INTENTS)[number];

/** the permission a user needs before the handler runs (defense in depth —
 *  the endpoint also checks it server-side) */
export const INTENT_PERMISSION: Record<Exclude<AssistantIntent, 'unknown' | 'help' | 'invoice_extraction_help'>, string> = {
  sales_summary: 'sales:read',
  top_products: 'sales:read',
  low_stock: 'inventory:read',
  stockout_risk: 'intelligence:read',
  customer_debts: 'sales:read',
  supplier_performance: 'purchasing:read',
  cash_position: 'financial-report:read',
  profitability: 'financial-report:read',
  alerts_summary: 'intelligence:read',
};

export interface ClassifiedIntent {
  intent: AssistantIntent;
  /** analysis window in days for windowed intents (bounded 1..365) */
  windowDays: number;
  /** row cap for list intents (bounded 1..10) */
  limit: number;
  /** optional product search text (≤60 chars, used ONLY as a bound parameter) */
  productSearch: string | null;
  rationale: string;
}

interface IntentRule {
  intent: AssistantIntent;
  patterns: RegExp[];
  rationale: string;
}

const RULES: IntentRule[] = [
  {
    intent: 'sales_summary',
    patterns: [/sales.*(today|this week|this month|yesterday|last \d+ days?)/i, /^(what|how much)\b.*(sold|revenue|turnover| takings)/i, /\b(revenue|turnover|takings)\b/i],
    rationale: 'question about sold amounts or revenue',
  },
  {
    intent: 'top_products',
    patterns: [/top|best[- ]?selling|most sold|highest[- ]selling/i, /which product/i],
    rationale: 'question about best-selling products',
  },
  {
    intent: 'stockout_risk',
    patterns: [/stockout|stock[- ]?out|will (we )?run out|risk of running|forecast/i],
    rationale: 'question about predicted stockouts',
  },
  {
    intent: 'low_stock',
    patterns: [/low stock|running low|reorder|out of stock|stock level|how many (do|are) (we|left)/i],
    rationale: 'question about stock levels',
  },
  {
    intent: 'customer_debts',
    patterns: [/(customer|debtor)s?\b.*(owe|debt|outstanding|balance|credit)/i, /who owes/i, /receivable|unpaid invoice/i],
    rationale: 'question about customer balances',
  },
  {
    intent: 'supplier_performance',
    patterns: [/supplier|vendor/i, /(who|which supplier).*(deliver|reliab|late)/i],
    rationale: 'question about suppliers',
  },
  {
    intent: 'cash_position',
    patterns: [/cash|bank balance|how much money|liquidity/i],
    rationale: 'question about cash or liquidity',
  },
  {
    intent: 'profitability',
    patterns: [/profit|margin|most profitable|gross margin/i],
    rationale: 'question about margins or profitability',
  },
  {
    intent: 'alerts_summary',
    patterns: [/alert|warning|anomal/i],
    rationale: 'question about intelligence alerts',
  },
  {
    intent: 'invoice_extraction_help',
    patterns: [/invoice.*(extract|scan|ocr|process)|process.*invoice|supplier invoice text/i],
    rationale: 'request to process a supplier invoice document',
  },
  {
    intent: 'help',
    patterns: [/^(help|what can you|capabilities|how do you)/i],
    rationale: 'capability question',
  },
];

const WINDOW_EXPR = /(?:last|past|in (?:the )?(?:last|past))?\s*(\d+)\s*days?/i;
const WINDOW_WORD: Array<[RegExp, number]> = [
  [/\btoday\b/i, 1],
  [/\byesterday\b/i, 2],
  [/\bthis week\b/i, 7],
  [/\bthis month\b/i, 30],
  [/\bthis quarter\b/i, 90],
];

/**
 * Deterministic intent classification. Ambiguous or unrecognized text is
 * classified `unknown` — the assistant then explains its capabilities
 * rather than guessing.
 */
export function classifyIntent(text: string): ClassifiedIntent {
  const base: ClassifiedIntent = { intent: 'unknown', windowDays: 30, limit: 5, productSearch: null, rationale: 'no intent pattern matched' };
  if (!text || text.trim().length === 0 || text.length > 500) {
    return { ...base, rationale: 'question empty or over the 500-character limit' };
  }
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(text))) {
      let windowDays = 30;
      const explicit = WINDOW_EXPR.exec(text);
      if (explicit) {
        windowDays = Math.min(365, Math.max(1, Number(explicit[1])));
      } else {
        for (const [re, days] of WINDOW_WORD) {
          if (re.test(text)) {
            windowDays = days;
            break;
          }
        }
      }
      const limitMatch = /\btop\s+(\d+)\b/i.exec(text);
      const limit = Math.min(10, Math.max(1, limitMatch ? Number(limitMatch[1]) : 5));
      // product search: quoted fragment or after "for"/"of" — bounded param, never SQL
      let productSearch: string | null = null;
      const quoted = /["“']([^"”']{2,60})["”']/.exec(text);
      if (quoted) productSearch = quoted[1]!.trim();
      else {
        const forMatch = /\b(?:for|of)\s+(?:the\s+)?product\s+([a-z0-9][a-z0-9 \-.]{1,59})/i.exec(text);
        if (forMatch) productSearch = forMatch[1]!.trim();
      }
      return {
        intent: rule.intent,
        windowDays,
        limit,
        productSearch,
        rationale: `matched ${rule.intent} (${rule.rationale})`,
      };
    }
  }
  return base;
}

/* ---------------------------- answer composition ---------------------------- */

export interface SalesSummaryData {
  windowDays: number;
  revenue: number;
  invoiceCount: number;
  averageInvoice: number | null;
  previousWindowRevenue: number | null;
}

export interface TopProductData {
  windowDays: number;
  products: Array<{ productCode: string; productName: string; revenue: number; quantityBase: number }>;
}
export interface LowStockData {
  products: Array<{ productCode: string; productName: string; onHandBase: number }>;
}
export interface StockoutRiskData {
  products: Array<{ productCode: string; stockoutProbability: number; daysOfSupply: number | null }>;
}
export interface CustomerDebtData {
  total: number;
  customers: Array<{ customerName: string; openBalance: number; overdueBalance: number }>;
}
export interface SupplierPerformanceData {
  suppliers: Array<{ supplierName: string; score: number; deliveries: number; p90LeadDays: number | null }>;
}
export interface CashPositionData {
  cashBalance: number | null;
  projectedClosing: number | null;
  lowCashDate: string | null;
  horizonWeeks: number;
}
export interface ProfitabilityData {
  windowDays: number;
  products: Array<{ productCode: string; marginPct: number | null; grossMargin: number }>;
}
export interface AlertsSummaryData {
  counts: { open: number; critical: number; warning: number };
  topAlerts: Array<{ title: string; severity: string }>;
}

function money(v: number): string {
  return v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Compose a deterministic, self-contained answer (used directly when no
 *  LLM is configured; used as the FACTS for the LLM when one is). */
export function composeAnswer(intent: AssistantIntent, data: unknown): string {
  switch (intent) {
    case 'sales_summary': {
      const d = data as SalesSummaryData;
      const delta =
        d.previousWindowRevenue != null && d.previousWindowRevenue > 0
          ? ` That is ${(d.revenue > d.previousWindowRevenue ? '+' : '')}${(((d.revenue - d.previousWindowRevenue) / d.previousWindowRevenue) * 100).toFixed(1)}% vs the previous ${d.windowDays} days.`
          : '';
      return `Revenue over the last ${d.windowDays} day(s) is ₵${money(d.revenue)} across ${d.invoiceCount} posted invoice(s)` +
        (d.averageInvoice != null ? ` (average ₵${money(d.averageInvoice)}).` : '.') + delta;
    }
    case 'top_products': {
      const d = data as TopProductData;
      if (d.products.length === 0) return `No posted sales in the last ${d.windowDays} day(s).`;
      const lines = d.products
        .map((p, i) => `${i + 1}. ${p.productCode} (${p.productName}) — ₵${money(p.revenue)} from ${p.quantityBase} base units`)
        .join('\n');
      return `Top ${d.products.length} product(s) by revenue over the last ${d.windowDays} day(s):\n${lines}`;
    }
    case 'low_stock': {
      const d = data as LowStockData;
      if (d.products.length === 0) return 'No tracked stock is at or below zero. Nothing to reorder from this view.';
      return `Products at or below zero on hand:\n${d.products.map((p) => `- ${p.productCode} (${p.productName}): ${p.onHandBase}`).join('\n')}\nUse the Demand Forecast page for reorder quantities.`;
    }
    case 'stockout_risk': {
      const d = data as StockoutRiskData;
      if (d.products.length === 0) return 'No product currently shows an elevated stockout probability.';
      return `Highest stockout probabilities (from the Phase 7b forecast):\n${d.products
        .map((p) => `- ${p.productCode}: ${(p.stockoutProbability * 100).toFixed(1)}%${p.daysOfSupply != null ? `, ~${p.daysOfSupply.toFixed(1)} days of supply` : ''}`)
        .join('\n')}`;
    }
    case 'customer_debts': {
      const d = data as CustomerDebtData;
      if (d.customers.length === 0) return 'No open customer balances — receivables are fully settled.';
      return `Open receivables total ₵${money(d.total)}. Largest balances:\n${d.customers
        .map((c) => `- ${c.customerName}: ₵${money(c.openBalance)} open${c.overdueBalance > 0 ? ` (₵${money(c.overdueBalance)} past terms)` : ''}`)
        .join('\n')}\nThe Collections tab on Financial Intelligence ranks them for follow-up.`;
    }
    case 'supplier_performance': {
      const d = data as SupplierPerformanceData;
      if (d.suppliers.length === 0) return 'No supplier deliveries recorded yet — scorecards appear after posted goods receipts.';
      return `Supplier scorecards (delivery reliability, fill rate, peer price):\n${d.suppliers
        .map((s) => `- ${s.supplierName}: score ${s.score.toFixed(1)}/100 from ${s.deliveries} delivery observation(s)` + (s.p90LeadDays != null ? `, P90 lead ${s.p90LeadDays} days` : ''))
        .join('\n')}`;
    }
    case 'cash_position': {
      const d = data as CashPositionData;
      const cash = d.cashBalance != null ? `₵${money(d.cashBalance)}` : 'not available (no cash GL balance recorded)';
      const projected =
        d.projectedClosing != null
          ? ` The ${d.horizonWeeks}-week projection closes at ₵${money(d.projectedClosing)}`
          : '';
      const low = d.lowCashDate ? ` and dips below the safety buffer from ${d.lowCashDate}.` : '.';
      return `Cash & bank balances: ${cash}.${projected}${low}`;
    }
    case 'profitability': {
      const d = data as ProfitabilityData;
      if (d.products.length === 0) return `No posted sales in the last ${d.windowDays} day(s) to compute margins.`;
      return `Best gross margins over the last ${d.windowDays} day(s):\n${d.products
        .map((p) => `- ${p.productCode}: ${p.marginPct != null ? `${p.marginPct.toFixed(1)}%` : 'n/a'} margin (₵${money(p.grossMargin)})`)
        .join('\n')}`;
    }
    case 'alerts_summary': {
      const d = data as AlertsSummaryData;
      if (d.counts.open === 0) return 'No open intelligence alerts. Run a scan on the Intelligence Alerts page to evaluate the rules now.';
      return `${d.counts.open} open alert(s): ${d.counts.critical} critical, ${d.counts.warning} warning. Top items: ${d.topAlerts
        .map((a) => `[${a.severity}] ${a.title}`)
        .join('; ')}.`;
    }
    case 'invoice_extraction_help':
      return 'Paste the supplier invoice text (or upload an image when an OCR provider is configured) on the AI Assistant page. I extract supplier, invoice number, date and line items into a REVIEW DRAFT — nothing is posted until a human enters it through the purchasing workflow.';
    case 'help':
      return [
        'I can answer questions about:',
        '- sales and revenue ("sales this month", "revenue last 14 days")',
        '- best sellers ("top 5 products this quarter")',
        '- stock ("low stock", "stockout risk")',
        '- customers ("who owes us money", "customer debts")',
        '- suppliers ("supplier performance")',
        '- cash ("cash position")',
        '- profitability ("most profitable products last 30 days")',
        '- alerts ("any alerts?")',
        '- supplier invoice extraction (paste invoice text)',
        'Every answer is computed from your tenant data with permission checks; I never write to the ledger.',
      ].join('\n');
    case 'unknown':
    default:
      return "I didn't recognize that question. Type \"help\" to see what I can answer — sales, stock, debts, suppliers, cash, profitability, alerts and invoice extraction. I can only answer from this fixed list; I never generate SQL or post to the ledger.";
  }
}

/* --------------------- supplier invoice text extraction --------------------- */

export interface ParsedInvoiceLine {
  description: string;
  quantity: number | null;
  unitPrice: number | null;
  lineTotal: number | null;
}

export interface ParsedInvoiceDraft {
  supplierHint: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  totalHint: number | null;
  lines: ParsedInvoiceLine[];
  warnings: string[];
}

const MONEY = /(?:₵|ghs|gh¢|cedis?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?![a-z0-9])/i;
const MONEY_GLOBAL = /(?:₵|ghs|gh¢|cedis?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?![a-z0-9])/gi;

function parseMoney(raw: string): number | null {
  const m = MONEY.exec(raw);
  if (!m) return null;
  const v = Number(m[1]!.replace(/,/g, ''));
  return Number.isFinite(v) ? v : null;
}

/**
 * Deterministic OCR-output parser for supplier invoice documents:
 * - supplier: the first non-empty line that is not a header keyword
 * - invoice number: "invoice no/number/#/ref"
 * - date: dd/mm/yyyy, dd-mm-yyyy or yyyy-mm-dd
 * - lines: "qty x description ... total" (total = qty × price is verified)
 * The result is a DRAFT for human review — never a posting.
 */
export function parseInvoiceText(text: string): ParsedInvoiceDraft {
  const warnings: string[] = [];
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (rawLines.length === 0) {
    return { supplierHint: null, invoiceNumber: null, invoiceDate: null, totalHint: null, lines: [], warnings: ['no text to parse'] };
  }

  const headerKeywords = /invoice|receipt|tax|vat|address|tel|phone|www|page|thank|customer|date|no\.?|#/i;

  let supplierHint: string | null = null;
  let invoiceNumber: string | null = null;
  let invoiceDate: string | null = null;
  let totalHint: number | null = null;
  const lines: ParsedInvoiceLine[] = [];

  for (const line of rawLines) {
    // invoice number
    if (invoiceNumber === null) {
      const m = /invoice\s*(?:no\.?|number|#|ref)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\/\-]{2,30})/i.exec(line);
      if (m && !/date/i.test(m[0])) invoiceNumber = m[1]!;
    }
    // date (dd/mm/yyyy, dd-mm-yyyy, yyyy-mm-dd)
    if (invoiceDate === null) {
      const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(line);
      const dmy = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})\b/.exec(line);
      if (iso) invoiceDate = iso[1]!;
      else if (dmy) {
        const [, d, mo, y] = dmy;
        invoiceDate = `${y}-${mo!.padStart(2, '0')}-${d!.padStart(2, '0')}`;
      }
    }
    // grand total
    if (/grand\s+total|total\s+due|amount\s+due|balance\s+due/i.test(line)) {
      const v = parseMoney(line);
      if (v != null) totalHint = v;
    }
    // item line: leading qty × price … trailing money
    const itemMatch = /^(\d+(?:\.\d+)?)\s*[x×*]\s*(.+)$/.exec(line);
    if (itemMatch) {
      const quantity = Number(itemMatch[1]);
      const rest = itemMatch[2]!;
      const moneyMatches = [...rest.matchAll(MONEY_GLOBAL)];
      if (moneyMatches.length >= 1) {
        const unitPrice = parseMoney(moneyMatches[0]![0]);
        const lineTotal = moneyMatches.length >= 2 ? parseMoney(moneyMatches[moneyMatches.length - 1]![0]) : null;
        const description = rest
          .replace(MONEY, ' ')
          .replace(/\s{2,}/g, ' ')
          .replace(MONEY, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim();
        if (quantity > 0 && unitPrice != null && description.length > 0) {
          if (lineTotal != null && Math.abs(quantity * unitPrice - lineTotal) > 0.011) {
            warnings.push(`line "${line}": qty × price (${(quantity * unitPrice).toFixed(2)}) ≠ stated total (${lineTotal.toFixed(2)}) — verify manually`);
          }
          lines.push({ description, quantity, unitPrice, lineTotal });
          continue;
        }
      }
    }
    // supplier guess: first line that is not a header keyword line
    if (supplierHint === null && !headerKeywords.test(line) && !/^\d/.test(line)) {
      supplierHint = line.slice(0, 80);
    }
  }

  if (lines.length === 0) warnings.push('no "quantity x description … price" lines recognized — enter items manually');
  if (invoiceDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) warnings.push('invoice date format unrecognized');

  return { supplierHint, invoiceNumber, invoiceDate, totalHint, lines, warnings };
}
