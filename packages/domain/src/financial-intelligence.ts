/**
 * Phase 7d / Directive 010 Priority 3 — financial intelligence.
 *
 * PURE functions: every recommendation is computed from observed ledger
 * data the caller loads over the RLS-scoped UnitOfWork, every score
 * carries the components behind it, and nothing here posts, allocates,
 * writes off or mutates ANY financial record. Explanations name the
 * inputs so an auditor can recompute each number by hand.
 *
 * Money values are plain numbers in the calling currency (₵); the
 * display layer formats them.
 */

/* ------------------------------ credit risk -------------------------------- */

export interface CreditRiskCustomer {
  customerId: string;
  /** agreed payment terms in days (used to classify on-time vs late) */
  termsDays: number;
  /** currently open (unpaid) invoice balances */
  openBalance: number;
  openInvoices: Array<{ invoiceId: string; amountOpen: number; daysOutstanding: number }>;
  /** historical days from invoice date to payment for SETTLED invoices */
  paymentLagsDays: number[];
  /** trailing-90-day sold amount (risk of exposure vs run-rate) */
  sales90d: number;
}

export interface CreditRiskAssessment {
  customerId: string;
  openBalance: number;
  openInvoiceCount: number;
  overdueBalance: number;
  overdueInvoiceCount: number;
  onTimeRate: number | null;
  /** probability a typical open invoice is paid after the agreed terms */
  latePaymentProbability: number | null;
  riskScore: number;
  riskBand: 'low' | 'medium' | 'high' | 'insufficient';
  explanation: string;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export function creditRiskAssessment(c: CreditRiskCustomer): CreditRiskAssessment {
  const overdue = c.openInvoices.filter((i) => i.daysOutstanding > c.termsDays);
  const overdueBalance = overdue.reduce((s, i) => s + i.amountOpen, 0);
  const onTimeRate =
    c.paymentLagsDays.length > 0
      ? c.paymentLagsDays.filter((l) => l <= c.termsDays).length / c.paymentLagsDays.length
      : null;
  const histLateShare = onTimeRate !== null ? 1 - onTimeRate : null;

  // share of the OPEN book that is already overdue
  const overdueShareOpen = c.openBalance > 0 ? overdueBalance / c.openBalance : null;

  // blended late-payment probability: history weighted with current behaviour
  const signals: number[] = [];
  if (histLateShare !== null) signals.push(histLateShare);
  if (overdueShareOpen !== null) signals.push(overdueShareOpen);
  const latePaymentProbability =
    signals.length > 0 ? signals.reduce((a, b) => a + b, 0) / signals.length : null;

  // exposure intensity: open balance vs trailing sales run-rate (capped)
  const exposureIntensity = c.sales90d > 0 ? clamp01(c.openBalance / c.sales90d) : null;

  // risk components (0..1), each explainable; missing evidence = neutral 0.5
  const risk =
    0.4 * (histLateShare ?? 0.5) +
    0.35 * (overdueShareOpen ?? 0.5) +
    0.25 * (exposureIntensity ?? 0.5);

  const evidenceCount =
    (c.paymentLagsDays.length > 0 ? 1 : 0) + (c.openBalance > 0 ? 1 : 0);
  const riskBand: CreditRiskAssessment['riskBand'] =
    evidenceCount === 0
      ? 'insufficient'
      : risk >= 0.6
        ? 'high'
        : risk >= 0.3
          ? 'medium'
          : 'low';

  const parts = [
    `${c.paymentLagsDays.length} settled invoice(s) in the payment history`,
    onTimeRate !== null ? `${(onTimeRate * 100).toFixed(0)}% paid within ${c.termsDays} days` : 'no payment history yet',
    c.openInvoices.length > 0
      ? `${overdue.length}/${c.openInvoices.length} open invoices past terms (₵${overdueBalance.toFixed(2)} of ₵${c.openBalance.toFixed(2)})`
      : 'no open invoices',
    exposureIntensity !== null
      ? `open balance is ${(exposureIntensity * 100).toFixed(0)}% of the 90-day sales run-rate`
      : 'no recent sales to compare exposure against',
  ];

  return {
    customerId: c.customerId,
    openBalance: c.openBalance,
    openInvoiceCount: c.openInvoices.length,
    overdueBalance,
    overdueInvoiceCount: overdue.length,
    onTimeRate,
    latePaymentProbability,
    riskScore: Math.round(risk * 1000) / 10,
    riskBand,
    explanation: parts.join('; ') + '.',
  };
}

/* ----------------------- receivables prioritization ------------------------ */

export interface ReceivableItem {
  invoiceId: string;
  customerId: string;
  customerName: string;
  amountOpen: number;
  daysPastTerms: number;
  /** credit-risk band of the customer (from creditRiskAssessment) */
  customerRiskBand: 'low' | 'medium' | 'high' | 'insufficient';
}

export interface ReceivablePriority {
  invoiceId: string;
  customerId: string;
  customerName: string;
  amountOpen: number;
  daysPastTerms: number;
  priorityScore: number;
  recommendedAction: 'send_statement' | 'payment_reminder' | 'escalate_and_hold';
  explanation: string;
}

const SEVERITY_BY_BUCKET: Array<{ max: number; multiplier: number; action: ReceivablePriority['recommendedAction'] }> = [
  { max: 30, multiplier: 1, action: 'send_statement' },
  { max: 60, multiplier: 1.5, action: 'payment_reminder' },
  { max: Number.POSITIVE_INFINITY, multiplier: 2.5, action: 'escalate_and_hold' },
];

const RISK_WEIGHT: Record<ReceivableItem['customerRiskBand'], number> = {
  high: 1.3,
  medium: 1.15,
  low: 1,
  insufficient: 1,
};

/** Rank open receivables: exposure × delinquency severity × customer risk. */
export function prioritizeReceivables(items: ReceivableItem[]): ReceivablePriority[] {
  return items
    .map((i) => {
      const bucket = SEVERITY_BY_BUCKET.find((b) => i.daysPastTerms <= b.max)!;
      const weight = RISK_WEIGHT[i.customerRiskBand];
      const score = i.amountOpen * bucket.multiplier * weight;
      const parts = [
        `₵${i.amountOpen.toFixed(2)} open`,
        i.daysPastTerms > 0
          ? `${i.daysPastTerms} days past terms (×${bucket.multiplier})`
          : 'within terms',
        i.customerRiskBand !== 'insufficient' ? `customer risk ${i.customerRiskBand} (×${weight})` : 'customer risk unknown',
      ];
      return {
        invoiceId: i.invoiceId,
        customerId: i.customerId,
        customerName: i.customerName,
        amountOpen: i.amountOpen,
        daysPastTerms: i.daysPastTerms,
        priorityScore: Math.round(score * 100) / 100,
        recommendedAction: bucket.action,
        explanation: `Priority = ${parts.join(' × ')} — ${bucket.action.replace(/_/g, ' ')}.`,
      };
    })
    .sort((a, b) => b.priorityScore - a.priorityScore);
}

/* --------------------------- cash-flow forecasting -------------------------- */

export interface CashFlowEntry {
  /** expected/settlement date (ISO yyyy-mm-dd) */
  date: string;
  amount: number;
  /** free-text provenance shown in the UI, e.g. "INV-0123 · AmaTrading" */
  label: string;
}

export interface CashFlowForecast {
  horizonDays: number;
  openingCash: number | null;
  safetyBuffer: number;
  weeks: Array<{
    label: string;
    from: string;
    to: string;
    inflow: number;
    outflow: number;
    net: number;
    closing: number | null;
  }>;
  totalInflow: number;
  totalOutflow: number;
  projectedClosing: number | null;
  /** first date the projected balance dips below the safety buffer (null = never) */
  lowCashDate: string | null;
  explanation: string;
}

function startOfWeek(d: Date): Date {
  const out = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = out.getUTCDay(); // 0=Sun
  out.setUTCDate(out.getUTCDate() - ((dow + 6) % 7)); // weeks start Monday
  return out;
}

/**
 * Weekly cash projection from expected AR receipts and AP dues. Inflows
 * use the CALLER-provided expected dates (typically invoice date +
 * per-customer empirical P50 payment lag); outflows use contractual due
 * dates. openingCash may be null when no cash GL balance is available —
 * the projection then reports flows and net only, honestly.
 */
export function cashFlowForecast(input: {
  today: string;
  horizonDays: number;
  openingCash: number | null;
  safetyBuffer?: number;
  inflows: CashFlowEntry[];
  outflows: CashFlowEntry[];
}): CashFlowForecast {
  const safetyBuffer = input.safetyBuffer ?? 0;
  const start = startOfWeek(new Date(`${input.today}T00:00:00Z`));
  const weeksCount = Math.max(1, Math.ceil(input.horizonDays / 7));
  const weeks: CashFlowForecast['weeks'] = [];
  let running = input.openingCash;

  for (let w = 0; w < weeksCount; w += 1) {
    const from = new Date(start.getTime() + w * 7 * 86_400_000);
    const to = new Date(from.getTime() + 6 * 86_400_000);
    const fromIso = from.toISOString().slice(0, 10);
    const toIso = to.toISOString().slice(0, 10);
    const inflow = input.inflows
      .filter((e) => e.date >= fromIso && e.date <= toIso)
      .reduce((s, e) => s + e.amount, 0);
    const outflow = input.outflows
      .filter((e) => e.date >= fromIso && e.date <= toIso)
      .reduce((s, e) => s + e.amount, 0);
    const net = inflow - outflow;
    if (running !== null) running += net;
    weeks.push({
      label: `W${w + 1}`,
      from: fromIso,
      to: toIso,
      inflow,
      outflow,
      net,
      closing: running,
    });
  }

  let lowCashDate: string | null = null;
  if (input.openingCash !== null) {
    for (const w of weeks) {
      if ((w.closing as number) < safetyBuffer) {
        lowCashDate = w.from;
        break;
      }
    }
  }

  const totalInflow = weeks.reduce((s, w) => s + w.inflow, 0);
  const totalOutflow = weeks.reduce((s, w) => s + w.outflow, 0);
  const parts = [
    `${weeksCount}-week projection`,
    input.openingCash !== null
      ? `opening cash ₵${input.openingCash.toFixed(2)}`
      : 'no cash GL balance available — flows reported without opening position',
    `${input.inflows.length} expected receipt(s) totalling ₵${totalInflow.toFixed(2)}`,
    `${input.outflows.length} payable(s) due totalling ₵${totalOutflow.toFixed(2)}`,
    lowCashDate
      ? `projected balance falls below the ₵${safetyBuffer.toFixed(2)} safety buffer in the week of ${lowCashDate}`
      : 'no safety-buffer breach projected',
  ];

  return {
    horizonDays: weeksCount * 7,
    openingCash: input.openingCash,
    safetyBuffer,
    weeks,
    totalInflow,
    totalOutflow,
    projectedClosing: input.openingCash !== null ? weeks[weeks.length - 1]!.closing : null,
    lowCashDate,
    explanation: parts.join('; ') + '.',
  };
}

/* ------------------------- customer segmentation ---------------------------- */

export interface SegmentCustomer {
  customerId: string;
  customerName: string;
  /** days since the last posted invoice (null = never bought) */
  lastPurchaseDaysAgo: number | null;
  invoiceCount: number;
  spend: number;
}

export interface CustomerSegmentRow {
  customerId: string;
  customerName: string;
  segment: 'dormant' | 'at_risk' | 'new' | 'loyal' | 'active';
  invoiceCount: number;
  spend: number;
  lastPurchaseDaysAgo: number | null;
  explanation: string;
}

/** Deterministic, explainable RFM-style segmentation. */
export function segmentCustomers(
  customers: SegmentCustomer[],
  opts: { dormantDays?: number; atRiskDays?: number; loyalInvoices?: number } = {},
): CustomerSegmentRow[] {
  const dormantDays = opts.dormantDays ?? 180;
  const atRiskDays = opts.atRiskDays ?? 90;
  const loyalInvoices = opts.loyalInvoices ?? 6;
  return customers.map((c) => {
    let segment: CustomerSegmentRow['segment'];
    let why: string;
    if (c.lastPurchaseDaysAgo == null) {
      segment = 'dormant';
      why = 'no purchases on record';
    } else if (c.lastPurchaseDaysAgo > dormantDays) {
      segment = 'dormant';
      why = `last purchase ${c.lastPurchaseDaysAgo} days ago (> ${dormantDays})`;
    } else if (c.lastPurchaseDaysAgo > atRiskDays) {
      segment = 'at_risk';
      why = `last purchase ${c.lastPurchaseDaysAgo} days ago (> ${atRiskDays})`;
    } else if (c.invoiceCount <= 2) {
      segment = 'new';
      why = `${c.invoiceCount} invoice(s) — building a history`;
    } else if (c.invoiceCount >= loyalInvoices) {
      segment = 'loyal';
      why = `${c.invoiceCount} invoices in the window with a purchase ${c.lastPurchaseDaysAgo} days ago`;
    } else {
      segment = 'active';
      why = `${c.invoiceCount} invoices, last purchase ${c.lastPurchaseDaysAgo} days ago`;
    }
    return {
      customerId: c.customerId,
      customerName: c.customerName,
      segment,
      invoiceCount: c.invoiceCount,
      spend: c.spend,
      lastPurchaseDaysAgo: c.lastPurchaseDaysAgo,
      explanation: `Segment ${segment}: ${why}.`,
    };
  });
}

/* ------------------------- working capital metrics -------------------------- */

export interface WorkingCapitalInput {
  /** average days from sale to collection (empirical payment lag median) */
  dsoDays: number | null;
  /** average days from supplier invoice to payment */
  dpoDays: number | null;
  /** value of stock on hand at cost */
  inventoryValue: number;
  /** trailing-365-day cost of goods sold */
  cogs365: number;
}

export interface WorkingCapitalMetrics {
  dsoDays: number | null;
  dpoDays: number | null;
  dioDays: number | null;
  cashConversionCycleDays: number | null;
  explanation: string;
}

export function workingCapitalMetrics(input: WorkingCapitalInput): WorkingCapitalMetrics {
  const dio = input.cogs365 > 0 ? (input.inventoryValue / input.cogs365) * 365 : null;
  const ccc =
    input.dsoDays !== null && input.dpoDays !== null && dio !== null
      ? input.dsoDays + dio - input.dpoDays
      : null;
  const parts = [
    input.dsoDays !== null ? `DSO ≈ ${input.dsoDays.toFixed(0)} days (median customer payment lag)` : 'DSO unknown (no settled invoices)',
    input.dpoDays !== null ? `DPO ≈ ${input.dpoDays.toFixed(0)} days (median supplier payment lag)` : 'DPO unknown (no settled supplier invoices)',
    dio !== null ? `DIO ≈ ${dio.toFixed(0)} days (₵${input.inventoryValue.toFixed(0)} stock at cost vs ₵${input.cogs365.toFixed(0)} annual COGS)` : 'DIO unknown (no COGS recorded)',
  ];
  if (ccc !== null) {
    parts.push(`cash conversion cycle ≈ ${ccc.toFixed(0)} days (DSO + DIO − DPO)`);
    if (ccc > 90) parts.push('working capital is heavily tied up — consider tightening collections or trimming slow stock');
    else if (ccc < 15) parts.push('working capital turns quickly');
  }
  return {
    dsoDays: input.dsoDays,
    dpoDays: input.dpoDays,
    dioDays: dio,
    cashConversionCycleDays: ccc,
    explanation: parts.join('; ') + '.',
  };
}

/* --------------------------- anomaly detection ------------------------------ */

export interface AnomalyPoint {
  date: string;
  value: number;
}

export interface Anomaly {
  date: string;
  value: number;
  /** robust z-score (Iglewicz-Hoaglin, median/MAD based) */
  zScore: number;
  direction: 'high' | 'low';
  expectedBand: [number, number];
}

export interface AnomalyReport {
  metric: string;
  threshold: number;
  median: number;
  mad: number;
  points: number;
  anomalies: Anomaly[];
  explanation: string;
}

/**
 * Robust daily-total anomaly detection (median + median absolute
 * deviation; immune to the outliers it is hunting). Pure and advisory —
 * a human investigates; nothing is written back.
 */
export function detectAnomalies(
  points: AnomalyPoint[],
  opts: { metric?: string; threshold?: number } = {},
): AnomalyReport {
  const metric = opts.metric ?? 'daily_total';
  const threshold = opts.threshold ?? 3.5;
  if (points.length < 8) {
    return {
      metric,
      threshold,
      median: NaN,
      mad: NaN,
      points: points.length,
      anomalies: [],
      explanation: `Only ${points.length} day(s) of history — at least 8 are required before anything is called an anomaly.`,
    };
  }
  const values = points.map((p) => p.value).sort((a, b) => a - b);
  const median = values[Math.floor(values.length / 2)]!;
  const absDev = points.map((p) => Math.abs(p.value - median)).sort((a, b) => a - b);
  const mad = absDev[Math.floor(absDev.length / 2)]!;
  // MAD == 0 (constant series): flag any change as a break with a huge z
  const scale = mad > 0 ? 1.4826 * mad : Math.max(1e-9, median * 0.01);
  const anomalies: Anomaly[] = [];
  for (const p of points) {
    const z = (p.value - median) / scale;
    if (Math.abs(z) >= threshold) {
      anomalies.push({
        date: p.date,
        value: p.value,
        zScore: Math.round(z * 100) / 100,
        direction: z > 0 ? 'high' : 'low',
        expectedBand: [median - threshold * scale, median + threshold * scale],
      });
    }
  }
  anomalies.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
  return {
    metric,
    threshold,
    median,
    mad,
    points: points.length,
    anomalies,
    explanation:
      `Robust z-scores over ${points.length} days (median ₵${median.toFixed(2)}, MAD ₵${mad.toFixed(2)}); ` +
      `|z| ≥ ${threshold} flags a day. ${anomalies.length} day(s) flagged. A human investigates — nothing is written back.`,
  };
}

/* --------------------- payment reconciliation suggestions ------------------- */

export interface UnmatchedPayment {
  paymentId: string;
  paymentCode: string;
  customerId: string | null;
  amount: number;
  businessDate: string;
}

export interface OpenInvoiceCandidate {
  invoiceId: string;
  invoiceCode: string;
  customerId: string;
  amountOpen: number;
  businessDate: string;
}

export interface ReconciliationSuggestion {
  paymentId: string;
  paymentCode: string;
  amount: number;
  matches: Array<{
    invoiceId: string;
    invoiceCode: string;
    amountOpen: number;
    /** 100 = exact amount match, lower = within tolerance */
    confidence: number;
    explanation: string;
  }>;
  explanation: string;
}

/**
 * Advisory match suggestions for unapplied customer payments: same
 * customer, amount within tolerance of the open balance, payment not
 * older than the invoice. Never allocates anything itself.
 */
export function suggestReconciliation(
  payments: UnmatchedPayment[],
  invoices: OpenInvoiceCandidate[],
  opts: { tolerancePct?: number } = {},
): ReconciliationSuggestion[] {
  const tolerancePct = opts.tolerancePct ?? 2;
  return payments.map((p) => {
    const candidates = p.customerId
      ? invoices.filter((i) => i.customerId === p.customerId && i.businessDate <= p.businessDate && i.amountOpen > 0)
      : invoices.filter((i) => i.businessDate <= p.businessDate && i.amountOpen > 0);
    const matches = candidates
      .map((i) => {
        const diffPct = Math.abs(i.amountOpen - p.amount) / Math.max(1e-9, i.amountOpen);
        if (diffPct > tolerancePct / 100) return null;
        const confidence =
          diffPct === 0 ? 100 : diffPct <= 0.005 ? 95 : diffPct <= 0.01 ? 90 : 80;
        return {
          invoiceId: i.invoiceId,
          invoiceCode: i.invoiceCode,
          amountOpen: i.amountOpen,
          confidence,
          explanation:
            `Open balance ₵${i.amountOpen.toFixed(2)} vs payment ₵${p.amount.toFixed(2)} ` +
            `(difference ${(diffPct * 100).toFixed(2)}%) from ${i.businessDate}.`,
        };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null)
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 3);
    const explanation =
      matches.length > 0
        ? `${matches.length} candidate invoice(s) within ${tolerancePct}% tolerance — review and allocate through the payments screen.`
        : `No open invoice within ${tolerancePct}% of this payment — contact the customer or leave it as a deposit/advance.`;
    return { paymentId: p.paymentId, paymentCode: p.paymentCode, amount: p.amount, matches, explanation };
  });
}

/* ----------------------- profitability intelligence ------------------------- */

export interface ProductMargin {
  productId: string;
  productCode: string;
  productName: string;
  revenue: number;
  cost: number;
  revenueRecent: number;
  costRecent: number;
  revenuePrior: number;
  costPrior: number;
}

export interface ProfitabilityRow {
  productId: string;
  productCode: string;
  productName: string;
  revenue: number;
  grossMargin: number;
  marginPct: number | null;
  marginPctRecent: number | null;
  marginPctPrior: number | null;
  marginTrend: 'improving' | 'eroding' | 'stable' | 'insufficient';
  explanation: string;
}

export interface ProfitabilityReport {
  rows: ProfitabilityRow[];
  totalRevenue: number;
  totalMargin: number;
  blendedMarginPct: number | null;
  erodingCount: number;
  explanation: string;
}

const marginPctOf = (revenue: number, cost: number): number | null =>
  revenue > 0 ? ((revenue - cost) / revenue) * 100 : null;

export function profitabilityIntelligence(products: ProductMargin[]): ProfitabilityReport {
  const rows: ProfitabilityRow[] = products.map((p) => {
    const margin = p.revenue - p.cost;
    const overall = marginPctOf(p.revenue, p.cost);
    const recent = marginPctOf(p.revenueRecent, p.costRecent);
    const prior = marginPctOf(p.revenuePrior, p.costPrior);
    let trend: ProfitabilityRow['marginTrend'] = 'insufficient';
    if (recent !== null && prior !== null) {
      const delta = recent - prior;
      trend = delta > 1.5 ? 'improving' : delta < -1.5 ? 'eroding' : 'stable';
    }
    const parts = [
      `gross margin ₵${margin.toFixed(2)} on ₵${p.revenue.toFixed(2)} revenue`,
      overall !== null ? `${overall.toFixed(1)}% margin` : 'no revenue',
    ];
    if (trend !== 'insufficient' && recent !== null && prior !== null) {
      parts.push(`recent ${recent.toFixed(1)}% vs prior ${prior.toFixed(1)}% → ${trend}`);
    }
    return {
      productId: p.productId,
      productCode: p.productCode,
      productName: p.productName,
      revenue: p.revenue,
      grossMargin: margin,
      marginPct: overall,
      marginPctRecent: recent,
      marginPctPrior: prior,
      marginTrend: trend,
      explanation: parts.join('; ') + '.',
    };
  });

  const totalRevenue = rows.reduce((s, r) => s + r.revenue, 0);
  const totalMargin = rows.reduce((s, r) => s + r.grossMargin, 0);
  return {
    rows: rows.sort((a, b) => b.grossMargin - a.grossMargin),
    totalRevenue,
    totalMargin,
    blendedMarginPct: marginPctOf(totalRevenue, totalRevenue - totalMargin),
    erodingCount: rows.filter((r) => r.marginTrend === 'eroding').length,
    explanation:
      `${rows.length} product(s) ranked by gross margin; ${rows.filter((r) => r.marginTrend === 'eroding').length} eroding vs the prior period. ` +
      'Margins come from posted invoice revenue and the recorded cost of goods.',
  };
}

/* ------------------------ stock-count assistance ---------------------------- */

export interface CountCandidate {
  productId: string;
  productCode: string;
  productName: string;
  valueOnHand: number;
  movements90d: number;
  daysSinceLastCount: number | null;
  negativeAdjustments90d: number;
}

export interface CountPriority {
  productId: string;
  productCode: string;
  productName: string;
  priorityScore: number;
  suggestedCadence: 'weekly' | 'monthly' | 'quarterly';
  explanation: string;
}

/**
 * Cycle-count prioritisation: relative value ×40 + movement intensity ×30 +
 * staleness ×20 + shrinkage signal ×10, each component bounded. The value
 * component uses the product's value share relative to the portfolio
 * average (1.0 = average), capped at 3× so a single high-value product
 * cannot dominate the scale.
 */
export function stockCountPriority(items: CountCandidate[]): CountPriority[] {
  const totalValue = items.reduce((s, i) => s + i.valueOnHand, 0);
  const maxMovements = Math.max(1, ...items.map((i) => i.movements90d));
  return items
    .map((i) => {
      const valueShare = totalValue > 0 ? i.valueOnHand / totalValue : 0;
      const avgShare = items.length > 0 ? 1 / items.length : 1;
      const valueIndex = avgShare > 0 ? valueShare / avgShare : 0; // 1.0 = portfolio average
      const movementIntensity = i.movements90d / maxMovements;
      const staleness =
        i.daysSinceLastCount == null ? 1 : Math.min(1, i.daysSinceLastCount / 180);
      const shrink = Math.min(1, i.negativeAdjustments90d / 3);
      const score =
        40 * Math.min(1, valueIndex / 3) +
        30 * movementIntensity +
        20 * staleness +
        10 * shrink;
      const cadence: CountPriority['suggestedCadence'] =
        score >= 60 ? 'weekly' : score >= 35 ? 'monthly' : 'quarterly';
      const parts = [
        `value ${valueIndex.toFixed(1)}× the portfolio average`,
        `${i.movements90d} stock movements in 90 days`,
        i.daysSinceLastCount == null ? 'never counted' : `last counted ${i.daysSinceLastCount} days ago`,
        i.negativeAdjustments90d > 0 ? `${i.negativeAdjustments90d} negative adjustment(s) in 90 days` : 'no shrinkage signal',
      ];
      return {
        productId: i.productId,
        productCode: i.productCode,
        productName: i.productName,
        priorityScore: Math.round(score * 10) / 10,
        suggestedCadence: cadence,
        explanation: `Count priority = ${parts.join('; ')}. Suggested cadence: ${cadence}.`,
      };
    })
    .sort((a, b) => b.priorityScore - a.priorityScore);
}
