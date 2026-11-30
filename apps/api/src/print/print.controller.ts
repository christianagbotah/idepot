import { Controller, ForbiddenException, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { hasPermission } from '@idepot/auth';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RbacGuard } from '../rbac/rbac.guard.js';
import type { Principal } from '../auth/jwt-auth.guard.js';
import { KIND_PERMISSION, PRINT_KINDS, type PrintKind } from './print.service.js';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Nest DI needs the runtime class (emitDecoratorMetadata)
import { PrintService } from './print.service.js';
import { NotFoundException } from '@nestjs/common';

/**
 * Print payload endpoints (Directive 009 Priority 3).
 *
 * GET /print/:kind/:id          — document kinds (invoice, quotation, PO, …)
 * GET /print/customer-statement/:customerId?asOf=YYYY-MM-DD
 * GET /print/supplier-statement/:supplierId?asOf=YYYY-MM-DD
 *
 * Authorization: the permission of the DOCUMENT'S OWN domain
 * (sales:read, purchasing:read, returns:read, …) is enforced per request —
 * a dynamic check because the required permission depends on `kind`
 * (mirrors RbacGuard's hasPermission semantics exactly).
 * Audit: PrintService writes document.print / document.reprint evidence
 * for every fetch, so a reprint is always visible in the audit trail.
 */
@UseGuards(JwtAuthGuard, RbacGuard)
@Controller('print')
export class PrintController {
  constructor(private readonly print: PrintService) {}

  @Get(':kind/:id')
  build(
    @Req() req: Request,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Query('asOf') asOf?: string,
  ) {
    const principal = req.principal as Principal | undefined;
    if (!principal) throw new ForbiddenException('no principal');
    if (!(PRINT_KINDS as readonly string[]).includes(kind)) {
      throw new NotFoundException(`unknown print kind: ${kind}`);
    }
    const p = kind as PrintKind;
    if (!hasPermission(principal.roles, [KIND_PERMISSION[p] as never])) {
      throw new ForbiddenException(`missing permission: ${KIND_PERMISSION[p]}`);
    }
    return this.print.build(
      { tenantId: principal.tenantId, userId: principal.userId, displayName: principal.displayName },
      p,
      id,
      { asOf },
    );
  }
}
