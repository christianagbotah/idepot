import { hasPermission } from '@idepot/auth';

/** Inventory/purchasing readers must not receive sales/fraud/customer evidence.
 * Full rule access requires financial-report:read; endpoint-level intelligence
 * permissions are still enforced separately by the RBAC guard.
 */
export function visibleAlertRules(roles: string[]): string[] | null {
  return hasPermission(roles, 'financial-report:read') ? null : [
    'dead-stock', 'stockout-risk', 'reorder-recommendation', 'duplicate:supplier', 'duplicate:product',
  ];
}
