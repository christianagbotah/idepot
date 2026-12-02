import { Injectable } from '@nestjs/common';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { UnitOfWork, type UowContext } from '../db/unit-of-work.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { ReceiptService } from '../sales/receipt.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { OrderService } from '../sales/order.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { PurchaseOrderService } from '../purchasing/purchase.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { RefundService } from '../returns/refund.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { TransferService } from '../inventory/transfer.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { ProductService } from '../catalog/product.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { OperationalReportsService } from '../reporting/operational-reports.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { ApPaymentService } from '../purchasing/ap-payment.service.js';
import { purchaseLineNet } from '@idepot/domain';
import type {
  CreditNoteDto,
  CustomerStatementDto,
  FulfillmentDto,
  QuotationDto,
  SupplierStatementDto,
  TransferDto,
} from '@idepot/contracts';
import type {
  PrintBranding,
  PurchaseOrderPrintModel,
  StatementPrintModel,
  SupplierStatementPrintModel,
  TransferPrintModel,
  WaybillPrintModel,
} from '@idepot/print-templates';

/**
 * Authoritative print payloads (Directive 009 Priority 3).
 *
 * EVERY document template is fed from the SAME services the operational
 * detail endpoints use — the print path never recomputes money: totals,
 * nets and balances are the posting engine's own figures, carried through
 * the exact DTOs the templates render.
 *
 * Every print (first or reprint) writes an `audit_event` row INSIDE the
 * read transaction; a document that was printed before is flagged
 * `reprint: true` with the evidence of the previous print(s) — the
 * owner-facing reprint-authorization trail.
 */
export const PRINT_KINDS = [
  'invoice',
  'receipt',
  'quotation',
  'proforma',
  'purchase-order',
  'credit-note',
  'customer-statement',
  'supplier-statement',
  'waybill',
  'product-label',
  'stock-transfer',
] as const;

export type PrintKind = (typeof PRINT_KINDS)[number];

export const KIND_PERMISSION: Record<PrintKind, string> = {
  invoice: 'sales:read',
  receipt: 'sales:read',
  quotation: 'sales:read',
  proforma: 'sales:read',
  waybill: 'sales:read',
  'purchase-order': 'purchasing:read',
  'credit-note': 'returns:read',
  'customer-statement': 'reports:read',
  'supplier-statement': 'ap:read',
  'product-label': 'catalog:read',
  'stock-transfer': 'inventory:read',
};

export interface PrintPayload {
  kind: PrintKind;
  /** 'a4' kinds render a complete HTML document; 'thermal' kinds render
   *  a ThermalDocument the page/ESC-POS bridge lays out. */
  format: 'a4' | 'thermal';
  businessName: string;
  branding: PrintBranding;
  /** true when audit_event already holds a print record for this document */
  reprint: boolean;
  reprintEvidence: { previousPrints: number; lastPrintedAt: string; lastPrintedBy: string | null } | null;
  /** template-specific model (QuotationPrintModel, ReceiptPayloadDto, …) */
  model: unknown;
}

@Injectable()
export class PrintService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly receipts: ReceiptService,
    private readonly orders: OrderService,
    private readonly purchases: PurchaseOrderService,
    private readonly refunds: RefundService,
    private readonly transfers: TransferService,
    private readonly products: ProductService,
    private readonly reports: OperationalReportsService,
    private readonly ap: ApPaymentService,
  ) {}

  async build(
    principal: { tenantId: string; userId: string; displayName: string },
    kind: PrintKind,
    id: string,
    opts: { asOf?: string; branchId?: string } = {},
  ): Promise<PrintPayload> {
    return this.uow.run({ tenantId: principal.tenantId }, async (ctx) => {
      // reprint evidence FIRST (before this call's own audit row lands)
      const prior = await ctx.query<{ n: string; last_at: string | null; last_by: string | null }>(
        `SELECT count(*)::text AS n, max(occurred_at)::text AS last_at,
                (array_agg(actor_display ORDER BY occurred_at DESC))[1] AS last_by
           FROM audit_event
          WHERE action IN ('document.print', 'document.reprint')
            AND entity_type = $1 AND entity_id = $2`,
        [`print:${kind}`, id],
      );
      const previousPrints = Number(prior.rows[0]?.n ?? '0');
      const reprint = previousPrints > 0;

      const branding = await this.loadBranding(ctx, principal.tenantId);
      const businessName = branding.businessName;
      const model = await this.buildModel(principal, kind, id, opts, branding, ctx);

      await ctx.audit.record({
        tenantId: principal.tenantId,
        actorUserId: principal.userId,
        actorDisplay: principal.displayName,
        action: reprint ? 'document.reprint' : 'document.print',
        entityType: `print:${kind}`,
        entityId: id,
        details: {
          asOf: opts.asOf ?? null,
          branchId: opts.branchId ?? null,
          previousPrints,
        },
      });

      return {
        kind,
        format: this.formatOf(kind),
        businessName,
        branding: branding.settings,
        reprint,
        reprintEvidence:
          reprint && prior.rows[0]?.last_at
            ? {
                previousPrints,
                lastPrintedAt: prior.rows[0]!.last_at!,
                lastPrintedBy: prior.rows[0]!.last_by,
              }
            : null,
        model,
      };
    });
  }

  private formatOf(kind: PrintKind): 'a4' | 'thermal' {
    return kind === 'receipt' || kind === 'product-label' || kind === 'credit-note' ? 'thermal' : 'a4';
  }

  /** tenant display name + optional versioned print.branding settings */
  private async loadBranding(
    ctx: UowContext,
    tenantId: string,
  ): Promise<{ businessName: string; settings: PrintBranding }> {
    const tenant = await ctx.query<{ name: string }>(`SELECT name FROM tenant WHERE id = $1`, [tenantId]);
    const settingsRows = await ctx.query<{ value: unknown }>(
      `SELECT value FROM tenant_setting
        WHERE tenant_id = $1 AND key = 'print.branding'
          AND effective_from <= CURRENT_DATE
          AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
        ORDER BY effective_from DESC LIMIT 1`,
      [tenantId],
    );
    const raw = (settingsRows.rows[0]?.value ?? {}) as Record<string, unknown>;
    const settings: PrintBranding = {
      logoUrl: typeof raw['logoUrl'] === 'string' ? (raw['logoUrl'] as string) : undefined,
      branchName: typeof raw['branchName'] === 'string' ? (raw['branchName'] as string) : undefined,
      footerText: typeof raw['footerText'] === 'string' ? (raw['footerText'] as string) : undefined,
      signatures: Array.isArray(raw['signatures'])
        ? (raw['signatures'] as unknown[]).filter((s): s is string => typeof s === 'string').slice(0, 4)
        : undefined,
    };
    return { businessName: tenant.rows[0]?.name ?? 'iDepot', settings };
  }

  private async productNames(ctx: UowContext, ids: string[]): Promise<Record<string, string>> {
    if (ids.length === 0) return {};
    const rows = await ctx.query<{ id: string; name: string }>(
      `SELECT id, name FROM product WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return Object.fromEntries(rows.rows.map((r) => [r.id, r.name]));
  }

  private async warehouseName(ctx: UowContext, id: string): Promise<string> {
    const rows = await ctx.query<{ name: string }>(`SELECT name FROM warehouse WHERE id = $1`, [id]);
    return rows.rows[0]?.name ?? id;
  }

  private async buildModel(
    principal: { tenantId: string },
    kind: PrintKind,
    id: string,
    opts: { asOf?: string },
    branding: { businessName: string; settings: PrintBranding },
    ctx: UowContext,
  ): Promise<unknown> {
    const tenantId = principal.tenantId;
    switch (kind) {
      case 'invoice':
      case 'receipt':
        // ONE authoritative payload drives both layouts (pos-hardware §4/§5)
        return this.receipts.invoiceReceipt(tenantId, id);

      case 'quotation':
      case 'proforma': {
        const q = (await this.orders.getQuotation(tenantId, id)) as QuotationDto;
        return {
          businessName: branding.businessName,
          quotation: q,
          productNames: await this.productNames(ctx, q.lines.map((l) => l.productId)),
          branding: branding.settings,
        };
      }

      case 'purchase-order': {
        const po = await this.purchases.getPurchaseOrder(tenantId, id);
        const lineNetById: Record<string, string> = {};
        for (const l of po.lines) {
          // server-computed per-line net (domain register C-23) keyed by line
          // id; a missing figure renders an EMPTY cell — never a local recompute
          lineNetById[l.id] = purchaseLineNet(l.orderedQuantityBase, l.unitPrice, l.lineDiscount ?? '0');
        }
        const unitCodes: Record<string, string> = {};
        const unitIds = po.lines.map((l) => l.unitId).filter((u): u is string => Boolean(u));
        if (unitIds.length > 0) {
          const rows = await ctx.query<{ id: string; code: string }>(
            `SELECT id, code FROM unit WHERE id = ANY($1::uuid[])`,
            [unitIds],
          );
          for (const r of rows.rows) unitCodes[r.id] = r.code;
        }
        const model: PurchaseOrderPrintModel = {
          businessName: branding.businessName,
          order: po,
          unitCodes,
          lineNetById,
          total: this.poTotal(po.lines.map((l) => lineNetById[l.id] ?? '0')),
          branding: branding.settings,
        };
        return model;
      }

      case 'credit-note': {
        // CreditNoteDto IS the thermal model (server-posted figures only)
        return (await this.refunds.getCreditNote(tenantId, id)) as CreditNoteDto;
      }

      case 'customer-statement': {
        const s = (await this.reports.customerStatement(
          tenantId,
          id,
          opts.asOf ?? new Date().toISOString().slice(0, 10),
        )) as CustomerStatementDto;
        const model: StatementPrintModel = {
          businessName: branding.businessName,
          statement: s,
          branding: branding.settings,
        };
        return model;
      }

      case 'supplier-statement': {
        const s = (await this.ap.supplierStatement(
          tenantId,
          id,
          opts.asOf ?? new Date().toISOString().slice(0, 10),
        )) as SupplierStatementDto;
        const model: SupplierStatementPrintModel = {
          businessName: branding.businessName,
          statement: s,
          branding: branding.settings,
        };
        return model;
      }

      case 'waybill': {
        const f = (await this.orders.getFulfillment(tenantId, id)) as FulfillmentDto;
        const names = await this.productNames(ctx, f.lines.map((l) => l.productId));
        const model: WaybillPrintModel = {
          businessName: branding.businessName,
          waybill: f,
          destination: await this.warehouseName(ctx, f.warehouseId),
          lines: f.lines.map((l) => ({
            productName: names[l.productId] ?? `Item ${l.productId.slice(0, 8)}`,
            quantity: l.quantityBase,
          })),
          branding: branding.settings,
        };
        return model;
      }

      case 'product-label': {
        const p = await this.products.get({ tenantId }, id);
        return {
          productName: p.name,
          productCode: p.code,
          unitCode: undefined as string | undefined,
          price: p.sellingPrice,
        };
      }

      case 'stock-transfer': {
        const t = (await this.transfers.get({ tenantId }, id)) as TransferDto;
        const names = await this.productNames(ctx, t.lines.map((l) => l.productId));
        const model: TransferPrintModel = {
          businessName: branding.businessName,
          transfer: t,
          fromWarehouseName: await this.warehouseName(ctx, t.fromWarehouseId),
          toWarehouseName: await this.warehouseName(ctx, t.toWarehouseId),
          lines: t.lines.map((l) => ({
            productName: names[l.productId] ?? `Item ${l.productId.slice(0, 8)}`,
            quantity: l.quantityBase,
          })),
          branding: branding.settings,
        };
        return model;
      }
    }
  }

  /** exact decimal sum of the server-computed line nets (BigInt math, 4dp) */
  private poTotal(nets: string[]): string {
    let acc = 0n;
    for (const n of nets) {
      const neg = n.startsWith('-');
      const body = neg ? n.slice(1) : n;
      const [i, f = ''] = body.split('.');
      acc += BigInt((neg ? '-' : '') + i + (f + '0000').slice(0, 4));
    }
    const s = (acc < 0n ? -acc : acc).toString().padStart(5, '0');
    const sign = acc < 0n ? '-' : '';
    return `${sign}${s.slice(0, -4) || '0'}.${s.slice(-4)}`;
  }
}
