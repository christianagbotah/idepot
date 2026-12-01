/**
 * Phase 7e / Directive 010 Priority 4 — conversational assistant service.
 *
 * SECURITY MODEL (deliberate, test-asserted):
 *  1. The user's natural language is classified into a FIXED intent
 *     catalog (pure domain classifier). User text NEVER becomes SQL —
 *     the only free-text that reaches a query is a length-bounded,
 *     parameterized product search.
 *  2. Every data intent requires a specific permission (checked here AND
 *     by the RBAC guard on the endpoint); no permission → refusal.
 *  3. Answers are computed deterministically from tenant data. An
 *     OPTIONAL LLM provider (configured via env) may evaluate the
 *     computed facts in explicit shadow mode; it never sees SQL capability
 *     and its output cannot replace the deterministic answer.
 *  4. Usage controls: per-user sliding-window rate limit and per-tenant
 *     daily budget, enforced before any handler runs. Each query is
 *     recorded in ai_model_run (intent, provider, tokens).
 *  5. There is NO write path: the assistant cannot post, allocate,
 *     approve or create documents. Supplier-invoice extraction returns a
 *     REVIEW DRAFT only.
 */
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import {
  classifyIntent,
  composeAnswer,
  parseInvoiceText,
  INTENT_PERMISSION,
  type AssistantIntent,
  type AlertsSummaryData,
  type CashPositionData,
  type CustomerDebtData,
  type LowStockData,
  type ParsedInvoiceDraft,
  type ProfitabilityData,
  type SalesSummaryData,
  type StockoutRiskData,
  type SupplierPerformanceData,
  type TopProductData,
} from '@idepot/domain';
import { hasPermission } from '@idepot/auth';
import { DomainError } from '@idepot/domain';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork, type UowContext } from '../db/unit-of-work.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { DemandForecastService } from './forecast.service.js';
import type { ForecastPrincipal } from './forecast.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { FinancialIntelligenceService } from './financial.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { ProcurementIntelligenceService } from './procurement.service.js';

import { visibleAlertRules } from './alert-access.js';
import { loadCurrentReceivables } from './ledger-evidence.js';

export type AssistantPrincipal = ForecastPrincipal & { roles: string[] };

/* --------------------------- AI provider abstraction ------------------------ */

export interface AiCompletionResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  providerId: string;
  model: string;
}

/** The ONLY capability an AI provider has in this system: turn prepared
 *  facts into phrasing. No SQL, no tools, no tenant writes. */
export interface AiProvider {
  readonly id: string;
  readonly model: string;
  isConfigured(): boolean;
  rephrase(facts: string, question: string, opts?: { timeoutMs?: number }): Promise<AiCompletionResult>;
}

export class OpenAiCompatibleProvider implements AiProvider {
  readonly id = 'openai-compatible';
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  readonly model: string;

  constructor(env: Record<string, string | undefined> = process.env as Record<string, string | undefined>) {
    this.baseUrl = (env.IDEPOT_AI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.apiKey = env.IDEPOT_AI_API_KEY;
    this.model = env.IDEPOT_AI_MODEL ?? 'gpt-4o-mini';
  }

  isConfigured(): boolean {
    return typeof this.apiKey === 'string' && this.apiKey.length > 0;
  }

  async rephrase(facts: string, question: string, opts: { timeoutMs?: number } = {}): Promise<AiCompletionResult> {
    if (!this.isConfigured()) throw new Error('AI provider not configured');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          max_tokens: 400,
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content:
                'You are the iDepot business assistant. You are given VERIFIED FACTS computed from the tenant ledger. ' +
                'Rephrase them into a clear short answer in the same language as the question. ' +
                'NEVER invent numbers, NEVER add facts that are not in the given facts, NEVER propose writing to the ledger. ' +
                'If the facts say something is unavailable, say so.',
            },
            { role: 'user', content: `Question: ${question}\n\nVerified facts:\n${facts}` },
          ],
        }),
      });
      if (!res.ok) throw new Error(`AI provider HTTP ${res.status}`);
      const body = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = body.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('AI provider returned no content');
      return {
        text,
        usage: { inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 },
        providerId: this.id,
        model: this.model,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ------------------------------- usage controls ------------------------------ */

const MINUTE_WINDOW_MS = 60_000;
const MAX_QUERIES_PER_MINUTE = 20;
const MAX_QUERIES_PER_DAY = 200;

/** Reserve a request durably before invoking any provider or data handler.
 * All API instances serialize reservations for the same tenant in PostgreSQL.
 * A failed request still consumes its reservation; a restart cannot refund it.
 * No advisory lock is held while an external provider is called.
 */
export class UsageController {
  constructor(private readonly uow: UnitOfWork) {}

  async check(tenantId: string, userId: string): Promise<{ allowed: boolean; reason?: string }> {
    return this.uow.run({ tenantId, userId }, async (ctx) => {
      await ctx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('idepot:assistant-quota:' || $1::text, 0))",
        [tenantId],
      );
      // Read the database clock after acquiring the tenant lock. Every replica
      // uses the same clock, including across UTC day boundaries.
      const res = await ctx.query<{ minute_used: number; day_used: number; at: string }>(
        `WITH tick AS (SELECT clock_timestamp() AS at)
         SELECT tick.at::text AS at,
           COUNT(r.tenant_id) FILTER (WHERE r.user_id = $2::uuid
             AND r.reserved_at > tick.at - ($3::integer * interval '1 millisecond'))::int AS minute_used,
           COUNT(r.tenant_id) FILTER (WHERE r.reserved_at >=
             (date_trunc('day', tick.at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))::int AS day_used
         FROM tick LEFT JOIN ai_assistant_usage r ON r.tenant_id = $1::uuid
           AND r.reserved_at >= LEAST(tick.at - ($3::integer * interval '1 millisecond'),
             (date_trunc('day', tick.at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))
         GROUP BY tick.at`,
        [tenantId, userId, MINUTE_WINDOW_MS],
      );
      const counts = res.rows[0]!;
      if (counts.minute_used >= MAX_QUERIES_PER_MINUTE) {
        return { allowed: false, reason: `rate limit: max ${MAX_QUERIES_PER_MINUTE} questions per minute` };
      }
      if (counts.day_used >= MAX_QUERIES_PER_DAY) {
        return { allowed: false, reason: `daily budget: max ${MAX_QUERIES_PER_DAY} assistant questions per tenant per day` };
      }
      await ctx.query(
        `INSERT INTO ai_assistant_usage (tenant_id, user_id, reserved_at) VALUES ($1, $2, $3::timestamptz)`,
        [tenantId, userId, counts.at],
      );
      return { allowed: true };
    });
  }
}

export interface AssistantAnswer {
  intent: AssistantIntent;
  answer: string;
  /** deterministic facts the answer was computed from (auditable) */
  evidence: {
    intent: string;
    permissionRequired: string | null;
    windowDays: number;
    params: Record<string, unknown>;
    rowsUsed: number;
    provider: string;
    model: string | null;
    usage: { inputTokens: number; outputTokens: number };
  };
  runId: string | null;
}

export interface AssistantCapabilities {
  intents: Array<{ intent: AssistantIntent; permission: string | null; example: string }>;
  provider: { id: string; model: string; configured: boolean; shadowOnly: boolean };
  limits: { perMinute: number; perDay: number };
}

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);
  private readonly provider: AiProvider;
  private readonly usage: UsageController;
  // Shadow evaluation is explicit opt-in; no external transfer by default.
  private shadowRephrase = process.env.IDEPOT_AI_SHADOW_REPHRASE === '1';

  constructor(
    private readonly uow: UnitOfWork,
    private readonly forecasts: DemandForecastService,
    private readonly financial: FinancialIntelligenceService,
    private readonly procurement: ProcurementIntelligenceService,
  ) {
    this.provider = new OpenAiCompatibleProvider();
    this.usage = new UsageController(uow);
  }

  /** test/di override — never injected by Nest */
  useProvider(provider: AiProvider): void {
    (this as unknown as { provider: AiProvider }).provider = provider;
    this.shadowRephrase = true;
  }

  /* ------------------------------- endpoints ------------------------------- */

  async capabilities(_principal: AssistantPrincipal): Promise<AssistantCapabilities> {
    const examples: Array<[AssistantIntent, string]> = [
      ['sales_summary', 'sales this month'],
      ['top_products', 'top 5 products last 30 days'],
      ['low_stock', 'low stock'],
      ['stockout_risk', 'stockout risk'],
      ['customer_debts', 'who owes us money'],
      ['supplier_performance', 'supplier performance'],
      ['cash_position', 'cash position'],
      ['profitability', 'most profitable products last 30 days'],
      ['alerts_summary', 'any alerts'],
      ['invoice_extraction_help', 'process a supplier invoice'],
      ['help', 'help'],
    ];
    return {
      intents: examples.map(([intent, example]) => ({
        intent,
        permission: intent in INTENT_PERMISSION ? INTENT_PERMISSION[intent as keyof typeof INTENT_PERMISSION] : null,
        example,
      })),
      provider: { id: this.provider.id, model: this.provider.model, configured: this.provider.isConfigured(), shadowOnly: true },
      limits: { perMinute: MAX_QUERIES_PER_MINUTE, perDay: MAX_QUERIES_PER_DAY },
    };
  }

  async query(principal: AssistantPrincipal, question: string): Promise<AssistantAnswer> {
    const budget = await this.usage.check(principal.tenantId, principal.userId);
    if (!budget.allowed) {
      return {
        intent: 'unknown', answer: `Refused: ${budget.reason}`, runId: null,
        evidence: { intent: 'unknown', permissionRequired: null, windowDays: 0, params: {},
          rowsUsed: 0, provider: 'none', model: null, usage: { inputTokens: 0, outputTokens: 0 } },
      };
    }

    const classified = classifyIntent(question);
    const permission =
      classified.intent in INTENT_PERMISSION
        ? INTENT_PERMISSION[classified.intent as keyof typeof INTENT_PERMISSION]
        : null;

    // help / extraction-help / unknown need no data and no permission
    if (classified.intent === 'help' || classified.intent === 'invoice_extraction_help' || classified.intent === 'unknown') {
      return this.finalize(principal, classified.intent, classified.rationale, permission, {
        answer: composeAnswer(classified.intent, {}),
        evidence: { rowsUsed: 0, provider: 'deterministic', usage: { inputTokens: 0, outputTokens: 0 }, params: { windowDays: classified.windowDays, limit: classified.limit } },
      });
    }

    // permission enforcement BEFORE any data access
    if (permission && !hasPermission(principal.roles, permission as Parameters<typeof hasPermission>[1])) {
      return this.finalize(principal, classified.intent, classified.rationale, permission, {
        answer: `You do not have the "${permission}" permission required for that question. Ask an administrator if you need access.`,
        evidence: { rowsUsed: 0, provider: 'deterministic', usage: { inputTokens: 0, outputTokens: 0 }, params: {} },
      });
    }

    const { data, rowsUsed, params } = await this.runHandler(principal, classified.intent, classified);
    const deterministic = composeAnswer(classified.intent, data);
    return this.finalize(principal, classified.intent, classified.rationale, permission, {
      answer: deterministic,
      evidence: { rowsUsed, provider: 'deterministic', usage: { inputTokens: 0, outputTokens: 0 }, params },
    }, question);
  }

  /** Daily management briefing — deterministic, no LLM required. */
  async briefing(principal: AssistantPrincipal): Promise<{ briefing: string; generatedAt: string; runId: string | null }> {
    const budget = await this.usage.check(principal.tenantId, principal.userId);
    if (!budget.allowed) throw new DomainError(`Refused: ${budget.reason ?? 'usage limit exceeded'}`, 'validation_failed');
    const lines: string[] = [];
    // A briefing is not a bypass around the individual intent permissions.
    const can = (intent: keyof typeof INTENT_PERMISSION) =>
      hasPermission(principal.roles, INTENT_PERMISSION[intent] as Parameters<typeof hasPermission>[1]);
    if (can('sales_summary')) {
      const recent = await this.salesSummary(principal, 2);
      lines.push(`Recent sales: ${composeAnswer('sales_summary', recent)}`);
    }
    if (can('customer_debts')) {
      const debts = await this.customerDebts(principal);
      lines.push(`Receivables: ${composeAnswer('customer_debts', debts).split('\n')[0]}`);
    }
    if (can('alerts_summary')) {
      const alerts = await this.alertsSummary(principal);
      lines.push(`Alerts: ${composeAnswer('alerts_summary', alerts).split('\n')[0]}`);
    }
    if (can('cash_position')) {
      const cash = await this.cashPosition(principal);
      lines.push(`Cash: ${composeAnswer('cash_position', cash)}`);
    }
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const runId = await this.recordRun(ctx, principal, 'phase7e-briefing', { lines: lines.length });
      return { briefing: lines.join('\n\n'), generatedAt: new Date().toISOString(), runId };
    });
  }

  /**
   * Supplier invoice text extraction. Image input is refused until a real
   * OCR transport is implemented and independently verified. Pasted text is
   * parsed deterministically. The result is a review draft — the caller
   * enters it through the normal purchasing workflow or not at all.
   */
  async extractInvoice(principal: AssistantPrincipal, input: { text?: string; imageBase64?: string }): Promise<{ draft: ParsedInvoiceDraft; source: string; runId: string | null }> {
    const budget = await this.usage.check(principal.tenantId, principal.userId);
    if (!budget.allowed) throw new DomainError(`Refused: ${budget.reason ?? 'usage limit exceeded'}`, 'validation_failed');
    // A text-only completion provider cannot perform OCR. Never send a
    // placeholder prompt and pass off its generated text as image evidence.
    // Reject image input even when a text provider is configured.
    if (input.imageBase64 !== undefined) {
      throw new BadRequestException('Image OCR is not implemented. Paste verified invoice text instead.');
    }
    const source = 'text';
    const text = (input.text ?? '').trim().slice(0, 20_000);
    if (!text) throw new BadRequestException('Invoice text is required.');
    const draft = parseInvoiceText(text);
    const runId = await this.uow.run({ tenantId: principal.tenantId }, async (ctx) =>
      this.recordRun(ctx, principal, 'phase7e-invoice-extraction', {
        source,
        lines: draft.lines.length,
        warnings: draft.warnings.length,
      }),
    );
    return { draft, source, runId };
  }

  /* ------------------------------- handlers -------------------------------- */

  private async runHandler(
    principal: AssistantPrincipal,
    intent: Exclude<AssistantIntent, 'unknown' | 'help' | 'invoice_extraction_help'>,
    classified: { windowDays: number; limit: number; productSearch: string | null },
  ): Promise<{ data: unknown; rowsUsed: number; params: Record<string, unknown> }> {
    switch (intent) {
      case 'sales_summary': {
        const data = await this.salesSummary(principal, classified.windowDays);
        return { data, rowsUsed: data.invoiceCount, params: { windowDays: classified.windowDays } };
      }
      case 'top_products': {
        const windowDays = classified.windowDays;
        const rows = await this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
          const res = await ctx.query<{ code: string; name: string; revenue: string; qty: string }>(
            `SELECT p.code, p.name, SUM(il.quantity_base * il.unit_price)::text AS revenue,
                    SUM(il.quantity_base)::text AS qty
               FROM invoice_line il
               JOIN invoice i ON i.id = il.invoice_id
               JOIN product p ON p.id = il.product_id
              WHERE i.status = 'posted' AND i.business_date >= CURRENT_DATE - ($2::text || ' days')::interval
                AND ($1::text IS NULL OR p.code ILIKE '%' || $1::text || '%' OR p.name ILIKE '%' || $1::text || '%')
              GROUP BY p.code, p.name
              ORDER BY SUM(il.quantity_base * il.unit_price) DESC
              LIMIT $3`,
            [classified.productSearch, String(windowDays), classified.limit],
          );
          return res.rows;
        });
        const data: TopProductData = {
          windowDays,
          products: rows.map((r) => ({ productCode: r.code, productName: r.name, revenue: Number(r.revenue), quantityBase: Number(r.qty) })),
        };
        return { data, rowsUsed: rows.length, params: { windowDays, limit: classified.limit, productSearch: classified.productSearch } };
      }
      case 'low_stock': {
        const rows = await this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
          const res = await ctx.query<{ code: string; name: string; on_hand: string }>(
            `SELECT p.code, p.name, COALESCE(SUM(sb.quantity_base), 0)::text AS on_hand
               FROM product p
               LEFT JOIN stock_balance sb ON sb.product_id = p.id
              WHERE ($1::text IS NULL OR p.code ILIKE '%' || $1::text || '%' OR p.name ILIKE '%' || $1::text || '%')
              GROUP BY p.code, p.name
             HAVING COALESCE(SUM(sb.quantity_base), 0) <= 0
              ORDER BY p.code
              LIMIT 10`,
            [classified.productSearch],
          );
          return res.rows;
        });
        const data: LowStockData = { products: rows.map((r) => ({ productCode: r.code, productName: r.name, onHandBase: Number(r.on_hand) })) };
        return { data, rowsUsed: rows.length, params: { productSearch: classified.productSearch } };
      }
      case 'stockout_risk': {
        const report = await this.forecasts.forecast(
          { tenantId: principal.tenantId, userId: principal.userId, displayName: principal.displayName },
          { maxProducts: 25, horizonDays: 14 },
        );
        const products = report.items
          .filter((i) => i.forecast.status === 'ok' && 'stockoutProbability' in i.recommendation)
          .map((i) => ({
            productCode: i.productCode,
            stockoutProbability: ('stockoutProbability' in i.recommendation ? i.recommendation.stockoutProbability : 0) as number,
            daysOfSupply: ('daysOfSupply' in i.recommendation ? i.recommendation.daysOfSupply : null) as number | null,
          }))
          .filter((p) => p.stockoutProbability >= 0.3)
          .sort((a, b) => b.stockoutProbability - a.stockoutProbability)
          .slice(0, classified.limit);
        const data: StockoutRiskData = { products };
        return { data, rowsUsed: products.length, params: { horizonDays: 14 } };
      }
      case 'customer_debts': {
        const data = await this.customerDebts(principal);
        return { data, rowsUsed: data.customers.length, params: { termsDays: 30 } };
      }
      case 'supplier_performance': {
        const report = await this.procurement.supplierScores(
          { tenantId: principal.tenantId, userId: principal.userId, displayName: principal.displayName },
          {},
        );
        const data: SupplierPerformanceData = {
          suppliers: report.suppliers.slice(0, classified.limit).map((s) => ({
            supplierName: s.supplierName,
            score: s.score,
            deliveries: s.deliveries,
            p90LeadDays: s.p90LeadDays,
          })),
        };
        return { data, rowsUsed: data.suppliers.length, params: {} };
      }
      case 'cash_position': {
        const data = await this.cashPosition(principal);
        return { data, rowsUsed: 1, params: {} };
      }
      case 'profitability': {
        const report = await this.financial.profitability(
          { tenantId: principal.tenantId, userId: principal.userId, displayName: principal.displayName },
          { windowDays: classified.windowDays },
        );
        const data: ProfitabilityData = {
          windowDays: classified.windowDays,
          products: report.rows
            .filter((r) => r.marginPct != null)
            .sort((a, b) => (b.marginPct ?? 0) - (a.marginPct ?? 0))
            .slice(0, classified.limit)
            .map((r) => ({ productCode: r.productCode, marginPct: r.marginPct, grossMargin: r.grossMargin })),
        };
        return { data, rowsUsed: data.products.length, params: { windowDays: classified.windowDays } };
      }
      case 'alerts_summary': {
        const data = await this.alertsSummary(principal);
        return { data, rowsUsed: data.counts.open, params: {} };
      }
      default:
        return { data: {}, rowsUsed: 0, params: {} };
    }
  }

  private async salesSummary(principal: AssistantPrincipal, windowDays: number): Promise<SalesSummaryData> {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const res = await ctx.query<{ revenue: string; cnt: string; prev: string | null }>(
        `SELECT
           COALESCE(SUM(CASE WHEN i.business_date >= CURRENT_DATE - ($1::text || ' days')::interval THEN i.total END), 0)::text AS revenue,
           COUNT(CASE WHEN i.business_date >= CURRENT_DATE - ($1::text || ' days')::interval THEN 1 END)::text AS cnt,
           COALESCE(SUM(CASE WHEN i.business_date < CURRENT_DATE - ($1::text || ' days')::interval
                              AND i.business_date >= CURRENT_DATE - (($1::int * 2)::text || ' days')::interval THEN i.total END), 0)::text AS prev
           FROM invoice i
          WHERE i.status = 'posted'`,
        [String(windowDays)],
      );
      const row = res.rows[0]!;
      const revenue = Number(row.revenue);
      const cnt = Number(row.cnt);
      const prevRaw = row.prev != null ? Number(row.prev) : null;
      return {
        windowDays,
        revenue,
        invoiceCount: cnt,
        averageInvoice: cnt > 0 ? revenue / cnt : null,
        previousWindowRevenue: prevRaw != null && prevRaw > 0 ? prevRaw : null,
      };
    });
  }

  private async customerDebts(principal: AssistantPrincipal): Promise<CustomerDebtData> {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const rows = await loadCurrentReceivables(ctx);
      const today = new Date().toISOString().slice(0, 10);
      const balances = new Map<string, { customerName: string; openBalance: number; overdueBalance: number }>();
      for (const row of rows) {
        const entry = balances.get(row.customer_id) ?? { customerName: row.customer_name, openBalance: 0, overdueBalance: 0 };
        const amount = Number(row.amount_open);
        entry.openBalance += amount;
        if ((Date.parse(today) - Date.parse(row.business_date)) / 86_400_000 > 30) entry.overdueBalance += amount;
        balances.set(row.customer_id, entry);
      }
      const customers = [...balances.values()].sort((a, b) => b.openBalance - a.openBalance);
      return { total: customers.reduce((sum, c) => sum + c.openBalance, 0), customers: customers.slice(0, 5) };
    });
  }

  private async cashPosition(principal: AssistantPrincipal): Promise<CashPositionData> {
    const overview = await this.financial.overview(
      { tenantId: principal.tenantId, userId: principal.userId, displayName: principal.displayName },
      { horizonDays: 56 },
    );
    return {
      cashBalance: overview.cashFlow.openingCash,
      projectedClosing: overview.cashFlow.projectedClosing,
      lowCashDate: overview.cashFlow.lowCashDate,
      horizonWeeks: overview.cashFlow.weeks.length,
    };
  }

  private async alertsSummary(principal: AssistantPrincipal): Promise<AlertsSummaryData> {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      const allowedRules = visibleAlertRules(principal.roles);
      const res = await ctx.query<{ open: string; critical: string; warning: string }>(
        `SELECT COUNT(CASE WHEN status = 'open' THEN 1 END)::text AS open,
                COUNT(CASE WHEN status = 'open' AND severity = 'critical' THEN 1 END)::text AS critical,
                COUNT(CASE WHEN status = 'open' AND severity = 'warning' THEN 1 END)::text AS warning
           FROM ai_alert WHERE ($1::text[] IS NULL OR rule_id = ANY($1::text[]))`,
        [allowedRules],
      );
      const top = await ctx.query<{ title: string; severity: string }>(
        `SELECT title, severity FROM ai_alert WHERE status = 'open'
            AND ($1::text[] IS NULL OR rule_id = ANY($1::text[]))
          ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC
          LIMIT 3`,
        [allowedRules],
      );
      return {
        counts: { open: Number(res.rows[0]!.open), critical: Number(res.rows[0]!.critical), warning: Number(res.rows[0]!.warning) },
        topAlerts: top.rows,
      };
    });
  }

  /* --------------------------- answer finalization -------------------------- */

  private async finalize(
    principal: AssistantPrincipal,
    intent: AssistantIntent,
    rationale: string,
    permission: string | null,
    partial: { answer: string; evidence: { rowsUsed: number; provider: string; usage: { inputTokens: number; outputTokens: number }; params: Record<string, unknown> } },
    question?: string,
  ): Promise<AssistantAnswer> {
    // Optional shadow-only LLM evaluation. The output cannot replace facts;
    // normal operation sends no question or ledger data to a provider.
    const answer = partial.answer;
    const providerId = partial.evidence.provider;
    let model: string | null = null;
    let attemptedProvider: string | null = null;
    let usage = partial.evidence.usage;
    if (this.shadowRephrase && this.provider.isConfigured() && question && intent !== 'unknown' && intent !== 'help') {
      try {
        const completion = await this.provider.rephrase(partial.answer, question);
        // A completion is not authoritative financial evidence. Until a
        // structured fidelity verifier exists, retain the computed answer.
        attemptedProvider = completion.providerId;
        model = completion.model;
        usage = completion.usage;
      } catch (err) {
        this.logger.warn(`AI provider rephrase failed; using deterministic answer: ${(err as Error).name}`);
      }
    }

    const runId = await this.uow.run({ tenantId: principal.tenantId }, async (ctx) =>
      this.recordRun(ctx, principal, 'phase7e-assistant-query', {
        intent,
        rationale,
        permissionRequired: permission,
        provider: providerId,
        attemptedProvider,
        attemptedModel: model,
        usage,
        rowsUsed: partial.evidence.rowsUsed,
      }),
    );

    return {
      intent,
      answer,
      evidence: {
        intent,
        permissionRequired: permission,
        windowDays: (partial.evidence.params.windowDays as number | undefined) ?? 0,
        params: partial.evidence.params,
        rowsUsed: partial.evidence.rowsUsed,
        provider: providerId,
        model: null,
        usage,
      },
      runId,
    };
  }

  private async recordRun(
    ctx: UowContext,
    principal: AssistantPrincipal,
    ruleId: string,
    config: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const res = await ctx.query<{ id: string }>(
        `INSERT INTO ai_model_run (tenant_id, rule_id, rule_version, config, config_hash,
                                   window_from, window_to, alerts_created, alerts_suppressed,
                                   status, triggered_by, finished_at)
         VALUES ($1, $2, '1.0.0', $3::jsonb, md5($3::text),
                 now() - interval '30 days', now(), 0, 0, 'completed', $4::uuid, now())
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
