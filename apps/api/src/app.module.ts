import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DbModule } from './db/db.module.js';
import { AuthService, TenancyLookupService } from './auth/auth.service.js';
import { AuthController } from './auth/auth.controller.js';
import { JwtAuthGuard } from './auth/jwt-auth.guard.js';
import { RbacGuard } from './rbac/rbac.guard.js';
import { DomainExceptionFilter } from './domain-exception.filter.js';
import { WarehouseController } from './warehouse/warehouse.controller.js';
import { WarehouseService } from './warehouse/warehouse.service.js';
import { WarehouseRepository } from './warehouse/warehouse.repository.js';
import { SampleDocumentController } from './documents/sample-document.controller.js';
import { SampleDocumentService } from './documents/sample-document.service.js';
import { ChangeFeedController } from './outbox/change-feed.controller.js';
import { ChangeFeedService } from './outbox/change-feed.service.js';
import { HealthController } from './health.controller.js';
import { InventoryController, StockAdjustmentController, StockCountController, TransferController } from './inventory/inventory.controller.js';
import { StockPoster } from './inventory/stock-poster.js';
import { StockCountService } from './inventory/stock-count.service.js';
import { StockAdjustmentService } from './inventory/stock-adjustment.service.js';
import { TransferService } from './inventory/transfer.service.js';
import { OpeningStockService } from './inventory/opening-stock.service.js';
import { BalanceRebuildService, InventoryReadService } from './inventory/balance-rebuild.service.js';
// Phase 2 — catalog / parties / pricing
import { ProductController } from './catalog/product.controller.js';
import { ProductService } from './catalog/product.service.js';
import { ProductRepository } from './catalog/product.repository.js';
import { CatalogReferenceController } from './catalog/catalog-reference.controller.js';
import { CatalogReferenceService } from './catalog/catalog-reference.service.js';
import { CatalogReferenceRepository } from './catalog/catalog-reference.repository.js';
import { CustomerController, SupplierController, PartyOpeningBalanceController } from './parties/party.controller.js';
import { PartyService } from './parties/party.service.js';
import { PartyRepository } from './parties/party.repository.js';
import { PricingController } from './pricing/pricing.controller.js';
import { PricingService } from './pricing/pricing.service.js';
import { PricingRepository } from './pricing/pricing.repository.js';
// Phase 3 — sales & POS
import { SalesController, PaymentController, DepositController, CreditController, CustomerBalanceController, QuotationController, SalesOrderController, FulfillmentController, ShiftController, SequenceController, SyncController } from './sales/sales.controller.js';
import { DocumentSequenceService } from './sales/document-sequence.service.js';
import { SalePoster } from './sales/sale-poster.js';
import { PaymentService } from './sales/payment.service.js';
import { OrderService } from './sales/order.service.js';
import { ShiftService } from './sales/shift.service.js';
import { ReceiptService } from './sales/receipt.service.js';
import { ReversalService } from './sales/reversal.service.js';
import { SyncService } from './sales/sync.service.js';
// Phase 3 hardening — financial configuration & evidence
import { FinancialConfigurationService } from './finance/financial-configuration.service.js';
import { TaxController, GlController } from './finance/finance.controller.js';
// Phase 4 — purchasing & AP
import { PurchasingController, ApController } from './purchasing/purchasing.controller.js';
import { PurchaseOrderService } from './purchasing/purchase.service.js';
import { ReceivingService } from './purchasing/receiving.service.js';
import { SupplierInvoiceService } from './purchasing/supplier-invoice.service.js';
import { ApPaymentService } from './purchasing/ap-payment.service.js';
import { SupplierAdjustmentService } from './purchasing/supplier-adjustment.service.js';
// Phase 4 — accounting
import { AccountingController } from './accounting/accounting.controller.js';
import { ChartOfAccountsService } from './accounting/chart-of-accounts.service.js';
import { JournalService } from './accounting/journal.service.js';
import { FinancialStatementsService } from './accounting/statements.service.js';
import { ReconciliationService } from './accounting/reconciliation.service.js';
import { BackfillService } from './accounting/backfill.service.js';
// Phase 4 — banking
import { BankingController } from './banking/banking.controller.js';
import { BankService } from './banking/bank.service.js';
// Phase 5 — returns, refunds, store credit, exchanges
import { ReturnsController } from './returns/returns.controller.js';
import { ReturnsService } from './returns/returns.service.js';
import { RefundService } from './returns/refund.service.js';
import { StoreCreditService } from './returns/store-credit.service.js';
import { ExchangeService } from './returns/exchange.service.js';
// Phase 5 — reporting, KPI, admin, loyalty
import { ReportsController } from './reporting/reporting.controller.js';
import { OperationalReportsService } from './reporting/operational-reports.service.js';
import { KpiService } from './reporting/kpi.service.js';
import { LoyaltyController } from './admin/loyalty.controller.js';
import { AdminService } from './admin/admin.service.js';
import { UsersAdminController } from './admin/users.controller.js';
import { DevicesAdminController } from './admin/devices.controller.js';
import { UsersService } from './admin/users.service.js';
// Phase 6 parity — cross-entity global search
import { SearchController } from './search/search.controller.js';
import { PrintController } from './print/print.controller.js';
import { PrintService } from './print/print.service.js';
import { SearchService } from './search/search.service.js';
// Phase 7a — rules-based intelligence (alert-only, never auto-acts)
import { IntelligenceController } from './intelligence/intelligence.controller.js';
import { IntelligenceService } from './intelligence/intelligence.service.js';
import { DemandForecastService } from './intelligence/forecast.service.js';
import { ProcurementIntelligenceService } from './intelligence/procurement.service.js';
import { FinancialIntelligenceService } from './intelligence/financial.service.js';
import { AssistantService } from './intelligence/assistant.service.js';

@Module({
  imports: [DbModule],
  controllers: [
    AuthController,
    WarehouseController,
    SampleDocumentController,
    ChangeFeedController,
    HealthController,
    InventoryController,
    StockCountController,
    StockAdjustmentController,
    TransferController,
    ProductController,
    CatalogReferenceController,
    CustomerController,
    SupplierController,
    PartyOpeningBalanceController,
    PricingController,
    // Phase 3 — sales & POS
    SalesController,
    PaymentController,
    DepositController,
    CreditController,
    CustomerBalanceController,
    QuotationController,
    SalesOrderController,
    FulfillmentController,
    ShiftController,
    SequenceController,
    SyncController,
    // Phase 3 hardening — financial configuration & evidence
    TaxController,
    GlController,
    // Phase 4 — purchasing & accounting & banking
    PurchasingController,
    ApController,
    AccountingController,
    BankingController,
    // Phase 5 — returns & refunds
    ReturnsController,
    ReportsController,
    LoyaltyController,
    UsersAdminController,
    DevicesAdminController,
    SearchController,
    PrintController,
    // Phase 7a — rules-based intelligence
    IntelligenceController,
  ],
  providers: [
    AuthService,
    TenancyLookupService,
    WarehouseService,
    WarehouseRepository,
    SampleDocumentService,
    ChangeFeedService,
    // Phase 2 — inventory (all authoritative writes via StockPoster inside the UoW)
    StockPoster,
    StockCountService,
    StockAdjustmentService,
    TransferService,
    OpeningStockService,
    BalanceRebuildService,
    InventoryReadService,
    // Phase 2 — catalog / parties / pricing
    ProductService,
    ProductRepository,
    CatalogReferenceService,
    CatalogReferenceRepository,
    PartyService,
    PartyRepository,
    PricingService,
    PricingRepository,
    // Phase 3 — sales & POS (all money paths inside the UoW via SalePoster)
    DocumentSequenceService,
    SalePoster,
    PaymentService,
    OrderService,
    ShiftService,
    ReceiptService,
    ReversalService,
    SyncService,
    // Phase 3 hardening — tax/GL/cost configuration, override approval,
    // journals (all invoked INSIDE posting transactions)
    FinancialConfigurationService,
    // Phase 4 — purchasing & AP (all money paths inside the UoW)
    PurchaseOrderService,
    ReceivingService,
    SupplierInvoiceService,
    ApPaymentService,
    SupplierAdjustmentService,
    // Phase 4 — accounting
    ChartOfAccountsService,
    JournalService,
    FinancialStatementsService,
    ReconciliationService,
    BackfillService,
    // Phase 4 — banking
    BankService,
    // Phase 5 — returns (lifecycle, credit notes via the same UoW,
    // refund engine, store credit, exchanges)
    ReturnsService,
    RefundService,
    StoreCreditService,
    ExchangeService,
    // Phase 5 — reporting, KPI, admin/audit/settings, loyalty foundation
    OperationalReportsService,
    KpiService,
    AdminService,
    UsersService,
    // Phase 6 parity — cross-entity global search
    SearchService,
    PrintService,
    // Phase 7a — rules-based intelligence
    IntelligenceService,
    DemandForecastService,
    ProcurementIntelligenceService,
    FinancialIntelligenceService,
    AssistantService,
    // global guard chain: authentication -> authorization
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RbacGuard },
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
  ],
})
export class AppModule {}
