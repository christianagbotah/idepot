/**
 * Mobile delivery/dispatch confirmation — Directive 010 Priority 5.
 *
 * Depot vans leave with a DISPATCH (transfer) manifest; the driver's
 * terminal confirms what actually ARRIVED per line, records the receiver,
 * and keeps shortfalls explicit. Offline-safe: sessions and their events
 * live in the local replica until the injected transport accepts them
 * (idempotent by client doc id). Confirming a delivery NEVER posts
 * stock or financial state itself — the server's transfer lifecycle
 * stays the single writer.
 */
import type { OfflineStorage } from '@idepot/offline';

export interface DeliveryRow {
  id: string;
  transfer_id: string;
  warehouse_to: string;
  driver: string;
  vehicle_ref: string | null;
  status: 'in_progress' | 'completed' | 'submitted' | 'failed';
  started_at: string;
  completed_at: string | null;
  receiver_name: string | null;
  receiver_ref: string | null;
  client_doc_id: string;
  submit_attempts: number;
  last_error: string | null;
}

export interface DeliveryLineRow {
  delivery_id: string;
  product_id: string;
  dispatched_base: number;
  delivered_base: number | null;
  shortfall_base: number;
  note: string | null;
}

export interface DeliveryTransport {
  /** returns true when the server accepted the confirmation (idempotent by clientDocId) */
  confirm(payload: {
    transferId: string;
    clientDocId: string;
    receiverName: string;
    receiverRef: string | null;
    lines: Array<{ productId: string; deliveredQuantityBase: number; note: string | null }>;
  }): Promise<boolean>;
}

export const DELIVERY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mobile_delivery (
     id TEXT PRIMARY KEY,
     transfer_id TEXT NOT NULL,
     warehouse_to TEXT NOT NULL,
     driver TEXT NOT NULL,
     vehicle_ref TEXT,
     status TEXT NOT NULL DEFAULT 'in_progress',
     started_at TEXT NOT NULL,
     completed_at TEXT,
     receiver_name TEXT,
     receiver_ref TEXT,
     client_doc_id TEXT NOT NULL UNIQUE,
     submit_attempts INTEGER NOT NULL DEFAULT 0,
     last_error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS mobile_delivery_line (
     delivery_id TEXT NOT NULL,
     product_id TEXT NOT NULL,
     dispatched_base REAL NOT NULL,
     delivered_base REAL,
     shortfall_base REAL NOT NULL DEFAULT 0,
     note TEXT,
     UNIQUE (delivery_id, product_id)
   )`,
];

const isoNow = () => new Date().toISOString();

function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export interface DispatchManifest {
  transferId: string;
  warehouseTo: string;
  driver: string;
  vehicleRef?: string | null;
  lines: Array<{ productId: string; dispatchedQuantityBase: number }>;
}

export class MobileDeliveryManager {
  constructor(private readonly storage: OfflineStorage) {
    for (const ddl of DELIVERY_SCHEMA) this.storage.exec(ddl);
  }

  /** start a delivery run from the dispatch manifest loaded from the replica */
  start(manifest: DispatchManifest, now: string = isoNow()): string {
    if (manifest.lines.length === 0) throw new Error('dispatch manifest has no lines');
    for (const l of manifest.lines) {
      if (!Number.isFinite(l.dispatchedQuantityBase) || l.dispatchedQuantityBase <= 0) {
        throw new Error(`invalid dispatched quantity for product ${l.productId}`);
      }
    }
    const existing = this.storage.all<{ id: string }>(
      `SELECT id FROM mobile_delivery WHERE transfer_id = ? AND status != 'failed'`,
      [manifest.transferId],
    )[0];
    if (existing) throw new Error(`a delivery for transfer ${manifest.transferId} already exists (${existing.id})`);

    return this.storage.transaction(() => {
      const id = uuid();
      this.storage.exec(
        `INSERT INTO mobile_delivery (id, transfer_id, warehouse_to, driver, vehicle_ref, status, started_at, completed_at, receiver_name, receiver_ref, client_doc_id, submit_attempts, last_error)
         VALUES (?, ?, ?, ?, ?, 'in_progress', ?, NULL, NULL, NULL, ?, 0, NULL)`,
        [id, manifest.transferId, manifest.warehouseTo, manifest.driver, manifest.vehicleRef ?? null, now, uuid()],
      );
      for (const l of manifest.lines) {
        this.storage.exec(
          `INSERT INTO mobile_delivery_line (delivery_id, product_id, dispatched_base, delivered_base, shortfall_base, note)
           VALUES (?, ?, ?, NULL, 0, NULL)`,
          [id, l.productId, l.dispatchedQuantityBase],
        );
      }
      return id;
    });
  }

  /**
   * Confirm an actually-arrived quantity. A shortfall (delivered <
   * dispatched) is RECORDED, never hidden; delivering MORE than
   * dispatched is refused — the van cannot create stock out of nothing.
   */
  confirmLine(
    deliveryId: string,
    productId: string,
    deliveredQuantityBase: number,
    note: string | null = null,
  ): DeliveryLineRow {
    if (!Number.isFinite(deliveredQuantityBase) || deliveredQuantityBase < 0) {
      throw new Error('delivered quantity must be a non-negative number');
    }
    const delivery = this.storage.all<DeliveryRow>(`SELECT * FROM mobile_delivery WHERE id = ?`, [deliveryId])[0];
    if (!delivery) throw new Error(`unknown delivery ${deliveryId}`);
    if (delivery.status !== 'in_progress') throw new Error(`delivery ${deliveryId} is ${delivery.status}`);
    const line = this.storage.all<DeliveryLineRow>(
      `SELECT * FROM mobile_delivery_line WHERE delivery_id = ? AND product_id = ?`,
      [deliveryId, productId],
    )[0];
    if (!line) throw new Error(`product ${productId} is not on this dispatch manifest — do not invent deliveries`);
    if (deliveredQuantityBase > line.dispatched_base) {
      throw new Error(
        `delivered ${deliveredQuantityBase} exceeds dispatched ${line.dispatched_base} for product ${productId} — check the manifest or the count`,
      );
    }
    this.storage.exec(
      `UPDATE mobile_delivery_line SET delivered_base = ?, shortfall_base = ?, note = ? WHERE delivery_id = ? AND product_id = ?`,
      [deliveredQuantityBase, line.dispatched_base - deliveredQuantityBase, note, deliveryId, productId],
    );
    return {
      delivery_id: deliveryId,
      product_id: productId,
      dispatched_base: line.dispatched_base,
      delivered_base: deliveredQuantityBase,
      shortfall_base: line.dispatched_base - deliveredQuantityBase,
      note,
    };
  }

  /** every line must have a confirmed quantity before completion. */
  complete(deliveryId: string, receiverName: string, receiverRef: string | null, now: string = isoNow()): void {
    const delivery = this.storage.all<DeliveryRow>(`SELECT * FROM mobile_delivery WHERE id = ?`, [deliveryId])[0];
    if (!delivery) throw new Error(`unknown delivery ${deliveryId}`);
    if (delivery.status !== 'in_progress') throw new Error(`delivery ${deliveryId} is ${delivery.status}`);
    if (!receiverName.trim()) throw new Error('receiver name is required for a delivery confirmation');
    const lines = this.storage.all<DeliveryLineRow>(
      `SELECT * FROM mobile_delivery_line WHERE delivery_id = ?`,
      [deliveryId],
    );
    const missing = lines.filter((l) => l.delivered_base == null || (l.delivered_base as unknown) === 'NULL');
    if (missing.length > 0) throw new Error(`${missing.length} line(s) not yet confirmed — confirm or zero them explicitly`);
    this.storage.exec(
      `UPDATE mobile_delivery SET status = 'completed', completed_at = ?, receiver_name = ?, receiver_ref = ? WHERE id = ?`,
      [now, receiverName.trim(), receiverRef, deliveryId],
    );
  }

  pending(): DeliveryRow[] {
    return this.storage.all<DeliveryRow>(
      `SELECT * FROM mobile_delivery WHERE status IN ('completed','failed') ORDER BY started_at`,
    );
  }

  async submitPending(transport: DeliveryTransport): Promise<{ submitted: number; failed: number }> {
    let submitted = 0;
    let failed = 0;
    for (const delivery of this.pending()) {
      const lines = this.storage.all<DeliveryLineRow>(`SELECT * FROM mobile_delivery_line WHERE delivery_id = ?`, [delivery.id]);
      try {
        const ok = await transport.confirm({
          transferId: delivery.transfer_id,
          clientDocId: delivery.client_doc_id,
          receiverName: delivery.receiver_name ?? '',
          receiverRef: delivery.receiver_ref,
          lines: lines.map((l) => ({
            productId: l.product_id,
            deliveredQuantityBase: l.delivered_base ?? 0,
            note: l.note,
          })),
        });
        if (ok) {
          this.storage.exec(`UPDATE mobile_delivery SET status = 'submitted', submit_attempts = submit_attempts + 1, last_error = NULL WHERE id = ?`, [delivery.id]);
          submitted += 1;
        } else {
          throw new Error('transport returned not-accepted');
        }
      } catch (err) {
        failed += 1;
        this.storage.exec(
          `UPDATE mobile_delivery SET status = 'failed', submit_attempts = submit_attempts + 1, last_error = ? WHERE id = ?`,
          [(err as Error).message.slice(0, 300), delivery.id],
        );
      }
    }
    return { submitted, failed };
  }
}
