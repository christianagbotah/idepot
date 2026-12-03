/**
 * Desktop POS terminal session — Directive 010 Priority 5.
 *
 * The OPERATIONAL core of the desktop terminal: binds the device to an
 * open cashier shift, accepts barcode-scan events into a cart, prices
 * lines OFFLINE from the product replica, validates the tender set with
 * the SAME pure domain rules as the server, and queues an idempotent
 * `sale.create` outbox event (the existing, server-understood sync
 * contract). Drawer-kick authorization stays guarded (open shift +
 * completed sale only). Financial truth is still posted server-side —
 * the terminal only proposes.
 */
import { validateTenderSet, type TenderInput } from '@idepot/domain';
import { KeyboardWedgeScanner, DEFAULT_SCANNER_CONFIG, type ScanEvent, type RejectedScan } from '@idepot/hardware';
import type { OfflineStorage } from '@idepot/offline';

export interface ReplicaProduct {
  product_id: string;
  code: string;
  name: string;
  /** price per BASE unit as a decimal string (the wire format) */
  unit_price: string;
  on_hand_base: number;
}

export interface CartLine {
  productId: string;
  code: string;
  name: string;
  quantityBase: number;
  unitPrice: string;
}

export interface PosSessionRow {
  id: string;
  shift_id: string | null;
  device_id: string;
  status: 'open' | 'closed';
  opened_at: string;
  closed_at: string | null;
}

export const POS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pos_session (
     id TEXT PRIMARY KEY,
     shift_id TEXT,
     device_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'open',
     opened_at TEXT NOT NULL,
     closed_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS pos_cart_line (
     session_id TEXT NOT NULL,
     product_id TEXT NOT NULL,
     code TEXT NOT NULL,
     name TEXT NOT NULL,
     quantity_base REAL NOT NULL,
     unit_price TEXT NOT NULL,
     UNIQUE (session_id, product_id)
   )`,
];

const isoNow = () => new Date().toISOString();

function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export interface PosSessionEvents {
  onScan?: (e: ScanEvent) => void;
  onReject?: (r: RejectedScan) => void;
  onUnknownBarcode?: (code: string) => void;
}

export class PosTerminalSession {
  readonly sessionId: string;
  private readonly scanner: KeyboardWedgeScanner;
  private products = new Map<string, ReplicaProduct>(); // by code
  private outboxHook: ((payload: unknown) => void) | null = null;

  constructor(
    private readonly storage: OfflineStorage,
    readonly deviceId: string,
    shiftId: string | null,
    private readonly events: PosSessionEvents = {},
    now: string = isoNow(),
  ) {
    for (const ddl of POS_SCHEMA) this.storage.exec(ddl);
    this.sessionId = uuid();
    this.storage.exec(
      `INSERT INTO pos_session (id, shift_id, device_id, status, opened_at, closed_at) VALUES (?, ?, ?, 'open', ?, NULL)`,
      [this.sessionId, shiftId, deviceId, now],
    );
    this.scanner = new KeyboardWedgeScanner(DEFAULT_SCANNER_CONFIG, {
      onScan: (e) => this.handleScan(e),
      onReject: (r) => this.events.onReject?.(r),
    });
  }

  /** load the offline product replica (call after each successful sync) */
  loadReplica(products: ReplicaProduct[]): void {
    this.products = new Map(products.map((p) => [p.code, p]));
  }

  /** wire the outbox enqueue (the offline engine's queueSale in the app shell) */
  onOutbox(hook: (payload: unknown) => void): void {
    this.outboxHook = hook;
  }

  /** feed raw keystrokes from the scanner wedge */
  keys(chunk: string, at: number = Date.now()): void {
    this.scanner.keys(chunk, at);
  }

  private handleScan(e: ScanEvent): void {
    this.events.onScan?.(e);
    const product = this.products.get(e.code);
    if (!product) {
      this.events.onUnknownBarcode?.(e.code);
      return;
    }
    // scanned lines add ONE base unit per scan (rapid rescans accumulate)
    this.addLine(product, 1);
  }

  /** manual line entry (weighted goods, keyed quantities) */
  addLine(product: ReplicaProduct, quantityBase: number): CartLine {
    if (this.status() !== 'open') throw new Error('POS session is closed');
    if (!Number.isFinite(quantityBase) || quantityBase <= 0) throw new Error('quantity must be positive');
    if (quantityBase > product.on_hand_base) {
      throw new Error(`requested ${quantityBase} exceeds replica on-hand ${product.on_hand_base} for ${product.code} — sync before selling`);
    }
    return this.storage.transaction(() => {
      const existing = this.storage.all<{ quantity_base: number }>(
        `SELECT * FROM pos_cart_line WHERE session_id = ? AND product_id = ?`,
        [this.sessionId, product.product_id],
      )[0];
      const newQty = (existing ? Number(existing.quantity_base) : 0) + quantityBase;
      if (existing) {
        this.storage.exec(
          `UPDATE pos_cart_line SET quantity_base = ? WHERE session_id = ? AND product_id = ?`,
          [newQty, this.sessionId, product.product_id],
        );
      } else {
        this.storage.exec(
          `INSERT INTO pos_cart_line (session_id, product_id, code, name, quantity_base, unit_price) VALUES (?, ?, ?, ?, ?, ?)`,
          [this.sessionId, product.product_id, product.code, product.name, newQty, product.unit_price],
        );
      }
      return { productId: product.product_id, code: product.code, name: product.name, quantityBase: newQty, unitPrice: product.unit_price };
    });
  }

  cart(): CartLine[] {
    return this.storage.all<{
      product_id: string; code: string; name: string; quantity_base: number; unit_price: string;
    }>(`SELECT * FROM pos_cart_line WHERE session_id = ?`, [this.sessionId]).map((r) => ({
      productId: r.product_id,
      code: r.code,
      name: r.name,
      quantityBase: Number(r.quantity_base),
      unitPrice: r.unit_price,
    }));
  }

  /** offline pricing — plain decimal arithmetic on the wire strings. */
  total(): string {
    let cents = 0n;
    for (const line of this.cart()) {
      // scale: both values carry ≤4dp; compute in micros to stay exact
      const qtyMicro = BigInt(Math.round(line.quantityBase * 1_000_000));
      const [int, frac = ''] = line.unitPrice.replace(/^\+/, '').split('.');
      const priceMicro = BigInt(int!) * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
      cents += qtyMicro * priceMicro; // micro × micro → 1e12 scale
    }
    // 1e12 scale → 2dp money string
    const money4 = cents / 1_000_000n; // now 1e6 scale (money µ)
    const intPart = money4 / 1_000_000n;
    const fracPart = (money4 % 1_000_000n).toString().padStart(6, '0').slice(0, 2);
    return `${intPart}.${fracPart}`;
  }

  /**
   * Validate the tender set OFFLINE with the exact domain rules the
   * server enforces, then queue the sale. Returns the outbox payload.
   * The drawer-kick decision belongs to the caller AFTER the server
   * confirms the sale (never on queued sales).
   */
  checkout(tenders: Array<{ method: TenderInput['method']; amount: string }>, customerId: string | null, now: string = isoNow()): {
    clientDocId: string;
    total: string;
    changeDue: string;
  } {
    if (this.status() !== 'open') throw new Error('POS session is closed');
    const lines = this.cart();
    if (lines.length === 0) throw new Error('cart is empty');
    const total = this.total();
    // exact tender validation (change due, overpayment rules, credit rules);
    // the domain returns the change as a bigint at MONEY_SCALE (4dp)
    const { changeDue } = validateTenderSet(tenders as TenderInput[], total);
    const change4 = changeDue.toString().padStart(5, '0');
    const changeStr = `${change4.slice(0, -4) || '0'}.${change4.slice(-4).slice(0, 2)}`;
    const clientDocId = uuid();
    const payload = {
      type: 'sale.create' as const,
      clientDocId,
      deviceId: this.deviceId,
      sessionId: this.sessionId,
      cart: lines.map((l) => ({ productId: l.productId, quantityBase: l.quantityBase.toFixed(6), unitPrice: l.unitPrice })),
      total,
      changeDue: changeStr,
      customerId,
      tenders,
      occurredAt: now,
    };
    if (!this.outboxHook) throw new Error('no outbox wired — cannot queue the sale');
    this.outboxHook(payload);
    return { clientDocId, total, changeDue: changeStr };
  }

  /** close the session (shift end); refuses with lines still in the cart */
  close(now: string = isoNow()): void {
    if (this.cart().length > 0) throw new Error('cart not empty — checkout or clear the cart before closing');
    this.storage.exec(`UPDATE pos_session SET status = 'closed', closed_at = ? WHERE id = ?`, [now, this.sessionId]);
  }

  status(): 'open' | 'closed' {
    return this.storage.all<{ status: 'open' | 'closed' }>(
      `SELECT * FROM pos_session WHERE id = ?`,
      [this.sessionId],
    )[0]!.status;
  }
}
