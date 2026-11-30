/**
 * Phase 7d / Directive 010 Priority 3 — financial intelligence service.
 *
 * Loads REAL ledger data over the RLS-scoped UnitOfWork (posted invoices,
 * payments + allocations, supplier invoices + payments, GL balances,
 * stock balances and movements) and feeds the PURE engine in
 * @idepot/domain financial-intelligence.ts.
 *
 * Everything here is READ-ONLY and ADVISORY: credit risk, cash-flow
 * projections, collection priorities, segmentation, anomalies,
 * reconciliation suggestions, profitability and count priorities are
 * evidence with explanations — never a posting, allocation or write-off.
 * An ai_model_run row records each scan (telemetry only).
 */
import { Injectable, Logger } from '@nestjs/common';
import {
  creditRiskAssessment,
  cashFlowForecast,
  detectAnomalies,
  prioritizeReceivables,
  profitabilityIntelligence,
  segmentCustomers,
  stockCountPriority,
  suggestReconciliation,
  workingCapitalMetrics,
  type CashFlowEntry,
  type CreditRiskCustomer,
  type CountCandidate,
  type OpenInvoiceCandidate,
  type ProductMargin,
  type ReceivableItem,
  type SegmentCustomer,
  type UnmatchedPayment,
} from '@idepot/domain';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork, type UowContext } from '../db/unit-of-work.js';

export type FinancialPrincipal = { tenantId: string; userId: string; displayName: string };

/** payment terms assumed when nothing better is known (legacy parity: 30 days) */
const DEFAULT_TERMS_DAYS = 30;

interface OpenInvoiceRow extends Record<string, unknown> {
  customer_id: string;
  customer_name: string;
  invoice_id: string;
  invoice_code: string;
  business_date: string;
  total: string;
  allocated: string;
}

interface SettledLagRow extends Record<string, unknown> {
  customer_id: string | null;
  lag_days: string;
}

interface ApRow extends Record<string, unknown> {
  invoice_id: string;
  invoice_code: string;
  supplier_name: string;
  due_date: string | null;
  business_date: string;
  total: string;
  paid: string;
}

export interface FinancialOverviewReport {
  generatedAt: string;
  windowDays: number;
  horizonWeeks: number;
  creditRisk: Array<ReturnType<typeof creditRiskAssessment> & { customerName: string }>;
  receivablesAging: {
    current: number;
    days1_30: number;
    days31_60: number;
    days61_90: number;
    over90: number;
    total: number;
  };
  cashFlow: ReturnType<typeof cashFlowForecast>;
  workingCapital: ReturnType<typeof workingCapitalMetrics>;
  salesAnomalies: ReturnType<typeof detectAnomalies>;
  segmentation: {
    counts: Record<string, number>;
    topBySpend: Array<{ customerId: string; customerName: string; segment: string; spend: number }>;
  };
  runId: string | null;
}

@Injectable()
export class FinancialIntelligenceService {
  private readonly logger = new Logger(FinancialIntelligenceService.name);

  constructor(private readonly uow: UnitOfWork) {}

  /* ------------------------------ data loaders ----------------------------- */

  private async loadOpenArInvoices(ctx: UowContext): Promise<OpenInvoiceRow[]> {
    const res = await ctx.query<OpenInvoiceRow>(
      `SELECT i.customer_id, c.name AS customer_name, i.id AS invoice_id, i.code AS invoice_code,
              i.business_date::text AS business_date, i.total::text, COALESCE(a.allocated, 0)::text AS allocated
         FROM invoice i
         JOIN customer c ON c.id = i.customer_id
         LEFT JOIN (SELECT invoice_id, SUM(amount) AS allocated
                      FROM payment_allocation GROUP BY invoice_id) a ON a.invoice_id = i.id
        WHERE i.status = 'posted' AND i.customer_id IS NOT NULL
          AND i.total - COALESCE(a.allocated, 0) > 0.0049
        ORDER BY i.business_date`,
    );
    return res.rows;
  }

  private async loadSettledPaymentLags(ctx: UowContext): Promise<SettledLagRow[]> {
    const res = await ctx.query<SettledLagRow>(
      `WITH settled AS (
         SELECT i.id, i.customer_id, i.business_date,
                (SELECT MAX(p.business_date)
                   FROM payment_allocation pa
                   JOIN payment p ON p.id = pa.payment_id
                  WHERE pa.invoice_id = i.id) AS settled_on
           FROM invoice i
          WHERE i.status = 'posted' AND i.customer_id IS NOT NULL
        )
        SELECT customer_id,
               (settled_on - business_date)::text AS lag_days
          FROM settled
         WHERE settled_on IS NOT NULL`,
    );
    return res.rows;
  }

  private async loadSales90dByCustomer(ctx: UowContext): Promise<Map<string, number>> {
    const res = await ctx.query<{ customer_id: string; sales: string }>(
      `SELECT customer_id, SUM(total)::text AS sales
         FROM invoice
        WHERE status = 'posted' AND customer_id IS NOT NULL
          AND business_date >= CURRENT_DATE - 90
        GROUP BY customer_id`,
    );
    return new Map(res.rows.map((r) => [r.customer_id, Number(r.sales)]));
  }

  private async loadOpenAp(ctx: UowContext): Promise<ApRow[]> {
    const res = await ctx.query<ApRow>(
      `SELECT si.id AS invoice_id, si.code AS invoice_code, s.name AS supplier_name,
              si.due_date::text AS due_date, si.business_date::text AS business_date,
              si.total::text, COALESCE(sp.paid, 0)::text AS paid
         FROM supplier_invoice si
         JOIN supplier s ON s.id = si.supplier_id
         LEFT JOIN (SELECT supplier_invoice_id, SUM(amount) AS paid
                      FROM supplier_payment_allocation GROUP BY supplier_invoice_id) sp
                  ON sp.supplier_invoice_id = si.id
        WHERE si.status IN ('posted','partially_paid')
          AND si.total - COALESCE(sp.paid, 0) > 0.0049`,
    );
    return res.rows;
  }

  private async loadSupplierPaymentLags(ctx: UowContext): Promise<number[]> {
    const res = await ctx.query<{ lag_days: string }>(
      `WITH settled AS (
         SELECT si.id, si.business_date,
                (SELECT MAX(p.business_date)
                   FROM supplier_payment_allocation spa
                   JOIN supplier_payment p ON p.id = spa.payment_id
                  WHERE spa.supplier_invoice_id = si.id) AS settled_on
           FROM supplier_invoice si
          WHERE si.status IN ('paid','partially_paid')
        )
        SELECT (settled_on - business_date)::text AS lag_days
          FROM settled WHERE settled_on IS NOT NULL`,
    );
    return res.rows.map((r) => Number(r.lag_days));
  }

  private async loadCashBalance(ctx: UowContext): Promise<number | null> {
    const res = await ctx.query<{ balance: string | null; accounts: string }>(
      `SELECT SUM(jl.debit - jl.credit)::text AS balance, COUNT(DISTINCT ga.id)::text AS accounts
         FROM journal_line jl
         JOIN gl_account ga ON ga.id = jl.account_id
        WHERE ga.account_type = 'asset'
          AND (ga.code = '1000' OR ga.id IN (SELECT gl_account_id FROM bank_account WHERE is_active))`,
    );
    const row = res.rows[0];
    if (!row || Number(row.accounts) === 0) return null;
    return Number(row.balance ?? 0);
  }

  /* ------------------------------ endpoints ------------------------------- */

  async overview(
    principal: FinancialPrincipal,
    opts: { windowDays?: number; horizonDays?: number; safetyBuffer?: number } = {},
  ): Promise<FinancialOverviewReport> {
    const windowDays = Math.min(Math.max(opts.windowDays ?? 90, 30), 365);
    const horizonDays = Math.min(Math.max(opts.horizonDays ?? 84, 7), 180);

    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const [openAr, lags, sales90, openAp, supplierLags] = await Promise.all([
        this.loadOpenArInvoices(ctx),
        this.loadSettledPaymentLags(ctx),
        this.loadSales90dByCustomer(ctx),
        this.loadOpenAp(ctx),
        this.loadSupplierPaymentLags(ctx),
      ]);
      const cashBalance = await this.loadCashBalance(ctx);

      // empirical per-customer median payment lag for expected receipt dates
      const lagsByCustomer = new Map<string, number[]>();
      for (const l of lags) {
        if (l.customer_id == null) continue;
        const list = lagsByCustomer.get(l.customer_id) ?? [];
        list.push(Number(l.lag_days));
        lagsByCustomer.set(l.customer_id, list);
      }
      const median = (xs: number[]): number | null => {
        if (xs.length === 0) return null;
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)]!;
      };
      const globalMedianLag = median(lags.map((l) => Number(l.lag_days)));

      // credit risk per customer (with any open balance or payment history)
      const customers = new Map<string, { name: string; open: Array<{ invoiceId: string; amountOpen: number; daysOutstanding: number }>; balance: number }>();
      for (const r of openAr) {
        const entry = customers.get(r.customer_id) ?? { name: r.customer_name, open: [], balance: 0 };
        const amountOpen = Number(r.total) - Number(r.allocated);
        const daysOutstanding = Math.floor((Date.now() - new Date(`${r.business_date}T00:00:00Z`).getTime()) / 86_400_000);
        entry.open.push({ invoiceId: r.invoice_id, amountOpen, daysOutstanding });
        entry.balance += amountOpen;
        customers.set(r.customer_id, entry);
      }
      const creditRisk = [...customers.entries()].map(([customerId, entry]) => {
        const input: CreditRiskCustomer = {
          customerId,
          termsDays: DEFAULT_TERMS_DAYS,
          openBalance: entry.balance,
          openInvoices: entry.open,
          paymentLagsDays: lagsByCustomer.get(customerId) ?? [],
          sales90d: sales90.get(customerId) ?? 0,
        };
        return { customerName: entry.name, ...creditRiskAssessment(input) };
      });
      creditRisk.sort((a, b) => b.openBalance - a.openBalance);

      // AR aging (terms = DEFAULT_TERMS_DAYS)
      const aging = { current: 0, days1_30: 0, days31_60: 0, days61_90: 0, over90: 0, total: 0 };
      for (const r of openAr) {
        const daysOutstanding = Math.floor((Date.now() - new Date(`${r.business_date}T00:00:00Z`).getTime()) / 86_400_000);
        const pastTerms = daysOutstanding - DEFAULT_TERMS_DAYS;
        const amountOpen = Number(r.total) - Number(r.allocated);
        if (pastTerms <= 0) aging.current += amountOpen;
        else if (pastTerms <= 30) aging.days1_30 += amountOpen;
        else if (pastTerms <= 60) aging.days31_60 += amountOpen;
        else if (pastTerms <= 90) aging.days61_90 += amountOpen;
        else aging.over90 += amountOpen;
        aging.total += amountOpen;
      }

      // cash-flow projection: inflows = open invoices at expected receipt date
      const inflows: CashFlowEntry[] = openAr.map((r) => {
        const lag = median(lagsByCustomer.get(r.customer_id) ?? []) ?? globalMedianLag ?? DEFAULT_TERMS_DAYS;
        const expected = new Date(`${r.business_date}T00:00:00Z`);
        expected.setUTCDate(expected.getUTCDate() + Math.max(0, Math.round(lag)));
        return {
          date: expected.toISOString().slice(0, 10),
          amount: Number(r.total) - Number(r.allocated),
          label: `${r.invoice_code} · ${r.customer_name}`,
        };
      });
      const outflows: CashFlowEntry[] = openAp.map((r) => ({
        date: r.due_date ?? r.business_date,
        amount: Number(r.total) - Number(r.paid),
        label: `${r.invoice_code} · ${r.supplier_name}`,
      }));
      const cashFlow = cashFlowForecast({
        today: new Date().toISOString().slice(0, 10),
        horizonDays,
        openingCash: cashBalance,
        safetyBuffer: opts.safetyBuffer ?? 0,
        inflows,
        outflows,
      });

      // working capital from empirical lags + real inventory value
      const inv = await ctx.query<{ value: string; cogs: string }>(
        `SELECT COALESCE((SELECT SUM(sb.quantity_base * COALESCE(p.purchase_price, 0))
                            FROM stock_balance sb JOIN product p ON p.id = sb.product_id), 0)::text AS value,
                COALESCE((SELECT SUM(i.cost_total) FROM invoice i
                           WHERE i.status = 'posted' AND i.cost_total IS NOT NULL
                             AND i.business_date >= CURRENT_DATE - 365), 0)::text AS cogs`,
      );
      const workingCapital = workingCapitalMetrics({
        dsoDays: median(lags.map((l) => Number(l.lag_days))),
        dpoDays: median(supplierLags),
        inventoryValue: Number(inv.rows[0]!.value),
        cogs365: Number(inv.rows[0]!.cogs),
      });

      // daily sales anomalies over the analysis window
      const daily = await ctx.query<{ d: string; total: string }>(
        `SELECT business_date::text AS d, SUM(total)::text AS total
           FROM invoice
          WHERE status = 'posted' AND business_date >= CURRENT_DATE - ($1::text || ' days')::interval
          GROUP BY business_date ORDER BY business_date`,
        [String(windowDays)],
      );
      const salesAnomalies = detectAnomalies(
        daily.rows.map((r) => ({ date: r.d, value: Number(r.total) })),
        { metric: 'daily_sales_total' },
      );

      // segmentation over the trailing 12 months
      const segRows = await ctx.query<{ customer_id: string; name: string; last_days: string | null; cnt: string; spend: string }>(
        `SELECT c.id AS customer_id, c.name,
                (CURRENT_DATE - MAX(i.business_date))::text AS last_days,
                COUNT(i.id)::text AS cnt, COALESCE(SUM(i.total), 0)::text AS spend
           FROM customer c
           LEFT JOIN invoice i ON i.customer_id = c.id AND i.status = 'posted'
                 AND i.business_date >= CURRENT_DATE - 365
          GROUP BY c.id, c.name`,
      );
      const segInput: SegmentCustomer[] = segRows.rows.map((r) => ({
        customerId: r.customer_id,
        customerName: r.name,
        lastPurchaseDaysAgo: r.last_days != null ? Math.round(Number(r.last_days)) : null,
        invoiceCount: Number(r.cnt),
        spend: Number(r.spend),
      }));
      const segments = segmentCustomers(segInput);
      const counts: Record<string, number> = {};
      for (const s of segments) counts[s.segment] = (counts[s.segment] ?? 0) + 1;
      const topBySpend = [...segments]
        .sort((a, b) => b.spend - a.spend)
        .slice(0, 10)
        .map((s) => ({ customerId: s.customerId, customerName: s.customerName, segment: s.segment, spend: s.spend }));

      const runId = await this.recordRun(ctx, principal, 'phase7d-financial-overview', {
        windowDays,
        horizonDays,
        customers: creditRisk.length,
        openAr: openAr.length,
        openAp: openAp.length,
      });

      return {
        generatedAt: new Date().toISOString(),
        windowDays,
        horizonWeeks: cashFlow.weeks.length,
        creditRisk,
        receivablesAging: aging,
        cashFlow,
        workingCapital,
        salesAnomalies,
        segmentation: { counts, topBySpend },
        runId,
      };
    });
  }

  /** Prioritised collection list (advisory). */
  async receivables(principal: FinancialPrincipal) {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const [openAr, lags, sales90] = await Promise.all([
        this.loadOpenArInvoices(ctx),
        this.loadSettledPaymentLags(ctx),
        this.loadSales90dByCustomer(ctx),
      ]);
      const lagsByCustomer = new Map<string, number[]>();
      for (const l of lags) {
        if (l.customer_id == null) continue;
        const list = lagsByCustomer.get(l.customer_id) ?? [];
        list.push(Number(l.lag_days));
        lagsByCustomer.set(l.customer_id, list);
      }
      const customers = new Map<string, { name: string; open: Array<{ invoiceId: string; amountOpen: number; daysOutstanding: number }>; balance: number }>();
      for (const r of openAr) {
        const entry = customers.get(r.customer_id) ?? { name: r.customer_name, open: [], balance: 0 };
        const amountOpen = Number(r.total) - Number(r.allocated);
        const daysOutstanding = Math.floor((Date.now() - new Date(`${r.business_date}T00:00:00Z`).getTime()) / 86_400_000);
        entry.open.push({ invoiceId: r.invoice_id, amountOpen, daysOutstanding });
        entry.balance += amountOpen;
        customers.set(r.customer_id, entry);
      }
      const risks = new Map<string, ReturnType<typeof creditRiskAssessment>>();
      for (const [customerId, entry] of customers) {
        risks.set(
          customerId,
          creditRiskAssessment({
            customerId,
            termsDays: DEFAULT_TERMS_DAYS,
            openBalance: entry.balance,
            openInvoices: entry.open,
            paymentLagsDays: lagsByCustomer.get(customerId) ?? [],
            sales90d: sales90.get(customerId) ?? 0,
          }),
        );
      }
      const items: ReceivableItem[] = openAr.map((r) => {
        const daysOutstanding = Math.floor((Date.now() - new Date(`${r.business_date}T00:00:00Z`).getTime()) / 86_400_000);
        const risk = risks.get(r.customer_id);
        return {
          invoiceId: r.invoice_id,
          customerId: r.customer_id,
          customerName: r.customer_name,
          amountOpen: Number(r.total) - Number(r.allocated),
          daysPastTerms: Math.max(0, daysOutstanding - DEFAULT_TERMS_DAYS),
          customerRiskBand: risk?.riskBand ?? 'insufficient',
        };
      });
      const prioritized = prioritizeReceivables(items);
      const runId = await this.recordRun(ctx, principal, 'phase7d-receivables-priority', { open: openAr.length });
      return { generatedAt: new Date().toISOString(), termsDays: DEFAULT_TERMS_DAYS, items: prioritized, runId };
    });
  }

  /** Reconciliation suggestions for unapplied payments (advisory). */
  async reconciliation(principal: FinancialPrincipal, opts: { tolerancePct?: number } = {}) {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const payRes = await ctx.query<{ payment_id: string; payment_code: string; customer_id: string | null; amount: string; business_date: string }>(
        `SELECT p.id AS payment_id, p.code AS payment_code, p.customer_id,
                (p.amount - p.change_given - p.unapplied)::text AS amount, p.business_date::text AS business_date
           FROM payment p
          WHERE p.unapplied < p.amount - p.change_given
          ORDER BY p.business_date DESC
          LIMIT 100`,
      );
      const payments: UnmatchedPayment[] = payRes.rows.map((r) => ({
        paymentId: r.payment_id,
        paymentCode: r.payment_code,
        customerId: r.customer_id,
        // allocated portion awaiting review
        amount: Number(r.amount),
        businessDate: r.business_date,
      }));
      const invRes = await ctx.query<{ invoice_id: string; invoice_code: string; customer_id: string; business_date: string; open: string }>(
        `SELECT i.id AS invoice_id, i.code AS invoice_code, i.customer_id, i.business_date::text AS business_date,
                (i.total - COALESCE(a.allocated, 0))::text AS open
           FROM invoice i
           LEFT JOIN (SELECT invoice_id, SUM(amount) AS allocated
                        FROM payment_allocation GROUP BY invoice_id) a ON a.invoice_id = i.id
          WHERE i.status = 'posted' AND i.customer_id IS NOT NULL
            AND i.total - COALESCE(a.allocated, 0) > 0.0049`,
      );
      const invoices: OpenInvoiceCandidate[] = invRes.rows.map((r) => ({
        invoiceId: r.invoice_id,
        invoiceCode: r.invoice_code,
        customerId: r.customer_id,
        amountOpen: Number(r.open),
        businessDate: r.business_date,
      }));
      const suggestions = suggestReconciliation(payments, invoices, { tolerancePct: opts.tolerancePct ?? 2 });
      const runId = await this.recordRun(ctx, principal, 'phase7d-payment-reconciliation', {
        unapplied: payments.length,
        openInvoices: invoices.length,
      });
      return {
        generatedAt: new Date().toISOString(),
        suggestions,
        note: 'Advisory only — allocate through the payments screen after human review; nothing is auto-allocated.',
        runId,
      };
    });
  }

  /** Product gross-margin intelligence with recent/prior trend split. */
  async profitability(principal: FinancialPrincipal, opts: { windowDays?: number } = {}) {
    const windowDays = Math.min(Math.max(opts.windowDays ?? 90, 30), 365);
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const res = await ctx.query<{
        product_id: string; code: string; name: string;
        revenue: string; cost: string;
        revenue_recent: string; cost_recent: string;
        revenue_prior: string; cost_prior: string;
      }>(
        `WITH lines AS (
           SELECT il.product_id, il.quantity_base * il.unit_price AS line_revenue,
                  il.quantity_base * COALESCE(il.cost_at_sale, 0) AS line_cost,
                  (CURRENT_DATE - i.business_date) AS age_days
             FROM invoice_line il
             JOIN invoice i ON i.id = il.invoice_id
            WHERE i.status = 'posted'
        )
        SELECT l.product_id, p.code, p.name,
               COALESCE(SUM(l.line_revenue), 0)::text AS revenue,
               COALESCE(SUM(l.line_cost), 0)::text AS cost,
               COALESCE(SUM(CASE WHEN l.age_days < $1 THEN l.line_revenue ELSE 0 END), 0)::text AS revenue_recent,
               COALESCE(SUM(CASE WHEN l.age_days < $1 THEN l.line_cost ELSE 0 END), 0)::text AS cost_recent,
               COALESCE(SUM(CASE WHEN l.age_days >= $1 AND l.age_days < 2 * $1 THEN l.line_revenue ELSE 0 END), 0)::text AS revenue_prior,
               COALESCE(SUM(CASE WHEN l.age_days >= $1 AND l.age_days < 2 * $1 THEN l.line_cost ELSE 0 END), 0)::text AS cost_prior
          FROM lines l JOIN product p ON p.id = l.product_id
         GROUP BY l.product_id, p.code, p.name`,
        [windowDays],
      );
      const margins: ProductMargin[] = res.rows.map((r) => ({
        productId: r.product_id,
        productCode: r.code,
        productName: r.name,
        revenue: Number(r.revenue),
        cost: Number(r.cost),
        revenueRecent: Number(r.revenue_recent),
        costRecent: Number(r.cost_recent),
        revenuePrior: Number(r.revenue_prior),
        costPrior: Number(r.cost_prior),
      }));
      const report = profitabilityIntelligence(margins);
      const runId = await this.recordRun(ctx, principal, 'phase7d-profitability', { products: margins.length, windowDays });
      return { generatedAt: new Date().toISOString(), windowDays, ...report, runId };
    });
  }

  /** Cycle-count prioritisation from value, movement, staleness, shrinkage. */
  async stockCountPriorities(principal: FinancialPrincipal) {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const res = await ctx.query<{
        product_id: string; code: string; name: string; qty: string; cost: string;
        movements: string; last_count: string | null; neg_adjust: string;
      }>(
        `SELECT p.id AS product_id, p.code, p.name,
                SUM(sb.quantity_base)::text AS qty,
                MAX(COALESCE(p.purchase_price, 0))::text AS cost,
                (SELECT COUNT(*) FROM stock_movement sm
                  WHERE sm.product_id = p.id AND sm.occurred_at >= now() - interval '90 days')::text AS movements,
                (SELECT MAX(sc.approved_at)::text
                   FROM stock_count_line scl JOIN stock_count sc ON sc.id = scl.count_id
                  WHERE scl.product_id = p.id AND sc.status = 'approved') AS last_count,
                (SELECT COUNT(*) FROM stock_movement sm2
                  WHERE sm2.product_id = p.id AND sm2.movement_type = 'adjustment'
                    AND sm2.quantity_base < 0 AND sm2.occurred_at >= now() - interval '90 days')::text AS neg_adjust
           FROM product p
           JOIN stock_balance sb ON sb.product_id = p.id
          GROUP BY p.id, p.code, p.name
         HAVING SUM(sb.quantity_base) > 0`,
      );
      const candidates: CountCandidate[] = res.rows.map((r) => {
        const lastCount = r.last_count ? Math.floor((Date.now() - new Date(r.last_count).getTime()) / 86_400_000) : null;
        return {
          productId: r.product_id,
          productCode: r.code,
          productName: r.name,
          valueOnHand: Number(r.qty) * Number(r.cost),
          movements90d: Number(r.movements),
          daysSinceLastCount: lastCount,
          negativeAdjustments90d: Number(r.neg_adjust),
        };
      });
      const prioritized = stockCountPriority(candidates);
      const runId = await this.recordRun(ctx, principal, 'phase7d-stock-count-priority', { products: candidates.length });
      return {
        generatedAt: new Date().toISOString(),
        items: prioritized,
        note: 'Advisory count priorities — raise counts through the stock-count screen.',
        runId,
      };
    });
  }

  /** ai_model_run telemetry for every advisory scan (never a financial write). */
  private async recordRun(
    ctx: UowContext,
    principal: FinancialPrincipal,
    ruleId: string,
    config: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const res = await ctx.query<{ id: string }>(
        `INSERT INTO ai_model_run (tenant_id, rule_id, rule_version, config, config_hash,
                                   window_from, window_to, alerts_created, alerts_suppressed,
                                   status, triggered_by, finished_at)
         VALUES ($1, $2, '1.0.0', $3::jsonb, md5($3::text),
                 now() - interval '365 days', now(), 0, 0, 'completed', $4::uuid, now())
         RETURNING id`,
        [principal.tenantId, ruleId, JSON.stringify(config), principal.userId],
      );
      return res.rows[0]?.id ?? null;
    } catch (err) {
      this.logger.warn(`ai_model_run telemetry insert failed: ${(err as Error).message}`);
      return null;
    }
  }
}
