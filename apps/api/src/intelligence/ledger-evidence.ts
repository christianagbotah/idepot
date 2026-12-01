/** Current posted receivables, shared by assistant and financial intelligence.
 * Unlike gross invoice less payment-only, this includes all five settlement
 * legs recognized by PaymentService.invoicePaidAmount. This is a current
 * operational snapshot, not a historical as-of reconstruction. Future-dated
 * evidence does not count towards today's actionable exposure.
 */
import type { UowContext } from '../db/unit-of-work.js';

export interface CurrentReceivable extends Record<string, unknown> {
  customer_id: string;
  customer_name: string;
  invoice_id: string;
  invoice_code: string;
  business_date: string;
  amount_open: string;
}

export async function loadCurrentReceivables(ctx: UowContext): Promise<CurrentReceivable[]> {
  const result = await ctx.query<CurrentReceivable>(
    `WITH balances AS (
       SELECT i.customer_id, c.name AS customer_name, i.id AS invoice_id, i.code AS invoice_code,
              i.business_date::text AS business_date,
              i.total
                - COALESCE((SELECT SUM(pa.amount) FROM payment_allocation pa
                    JOIN payment p ON p.id = pa.payment_id AND p.tenant_id = pa.tenant_id
                   WHERE pa.tenant_id = i.tenant_id AND pa.invoice_id = i.id AND p.business_date <= CURRENT_DATE), 0)
                - COALESCE((SELECT SUM(ca.amount) FROM credit_application ca
                   WHERE ca.tenant_id = i.tenant_id AND ca.invoice_id = i.id
                     AND (ca.created_at AT TIME ZONE 'UTC')::date <= CURRENT_DATE), 0)
                - COALESCE((SELECT SUM(cn.ar_amount) FROM credit_note cn
                   WHERE cn.tenant_id = i.tenant_id AND cn.invoice_id = i.id AND cn.business_date <= CURRENT_DATE), 0)
                - COALESCE((SELECT SUM(scr.amount) FROM store_credit_redemption scr
                   WHERE scr.tenant_id = i.tenant_id AND scr.invoice_id = i.id AND scr.business_date <= CURRENT_DATE), 0)
                - COALESCE((SELECT SUM(e.consumed_refund_amount) FROM exchange e
                   WHERE e.tenant_id = i.tenant_id AND e.replacement_invoice_id = i.id AND e.business_date <= CURRENT_DATE), 0) AS amount_open
         FROM invoice i JOIN customer c ON c.id = i.customer_id AND c.tenant_id = i.tenant_id
        WHERE i.tenant_id = $1 AND i.status = 'posted' AND i.business_date <= CURRENT_DATE
     ) SELECT customer_id, customer_name, invoice_id, invoice_code, business_date, amount_open::text
         FROM balances WHERE amount_open > 0 ORDER BY business_date, invoice_id`,
    [ctx.tenantId],
  );
  return result.rows;
}
