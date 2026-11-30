/**
 * Mobile stock-taking workflow — Directive 010 Priority 5.
 *
 * A field terminal flow over the offline SQLite replica: a count session
 * captures counted quantities against the system snapshot KNOWN AT COUNT
 * TIME (so later server-side movements cannot corrupt the variance),
 * computes variances, and queues an idempotent submission per session.
 * The submission TRANSPORT is injected (the app wires it to the real
 * /inventory/counts endpoint when online; offline it stays queued and
 * retried). Variance APPROVAL stays a human decision on the server —
 * this module only proposes.
 */
import type { OfflineStorage } from '@idepot/offline';

export interface CountSessionRow {
  id: string;
  warehouse_id: string;
  authority: string;
  status: 'open' | 'completed' | 'submitted' | 'failed';
  created_at: string;
  completed_at: string | null;
  client_doc_id: string;
  submit_attempts: number;
  last_error: string | null;
}

export interface CountLineRow {
  session_id: string;
  product_id: string;
  counted_quantity_base: number;
  system_quantity_base: number;
  variance_base: number;
  counted_at: string;
  counted_by: string;
}

export interface SubmissionTransport {
  /** returns true when the server accepted the session (idempotent by clientDocId) */
  submit(session: {
    warehouseId: string;
    authority: string;
    clientDocId: string;
    lines: Array<{ productId: string; countedQuantityBase: number; systemQuantityBase: number }>;
  }): Promise<boolean>;
}

export const COUNT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mobile_count_session (
     id TEXT PRIMARY KEY,
     warehouse_id TEXT NOT NULL,
     authority TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'open',
     created_at TEXT NOT NULL,
     completed_at TEXT,
     client_doc_id TEXT NOT NULL UNIQUE,
     submit_attempts INTEGER NOT NULL DEFAULT 0,
     last_error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS mobile_count_line (
     session_id TEXT NOT NULL,
     product_id TEXT NOT NULL,
     counted_quantity_base REAL NOT NULL,
     system_quantity_base REAL NOT NULL,
     variance_base REAL NOT NULL,
     counted_at TEXT NOT NULL,
     counted_by TEXT NOT NULL,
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

export class MobileCountManager {
  constructor(private readonly storage: OfflineStorage) {
    for (const ddl of COUNT_SCHEMA) this.storage.exec(ddl);
  }

  openSession(warehouseId: string, authority: string, now: string = isoNow()): string {
    const id = uuid();
    this.storage.exec(
      `INSERT INTO mobile_count_session (id, warehouse_id, authority, status, created_at, completed_at, client_doc_id, submit_attempts, last_error)
       VALUES (?, ?, ?, 'open', ?, NULL, ?, 0, NULL)`,
      [id, warehouseId, authority, now, uuid()],
    );
    return id;
  }

  /**
   * Record a counted quantity. `systemQuantityBase` is the terminal's
   * replica snapshot at count time — never re-fetched later, so the
   * variance is exactly what the counter saw.
   */
  recordLine(
    sessionId: string,
    productId: string,
    countedQuantityBase: number,
    systemQuantityBase: number,
    countedBy: string,
    now: string = isoNow(),
  ): CountLineRow {
    if (!Number.isFinite(countedQuantityBase) || countedQuantityBase < 0) {
      throw new Error('counted quantity must be a non-negative number');
    }
    if (!Number.isFinite(systemQuantityBase) || systemQuantityBase < 0) {
      throw new Error('system quantity must be a non-negative number');
    }
    const session = this.storage.all<CountSessionRow>(
      `SELECT * FROM mobile_count_session WHERE id = ?`,
      [sessionId],
    )[0];
    if (!session) throw new Error(`unknown count session ${sessionId}`);
    if (session.status !== 'open') throw new Error(`count session ${sessionId} is ${session.status} — cannot record lines`);

    return this.storage.transaction(() => {
      // re-counting the same product REPLACES the line (last scan wins)
      this.storage.exec(`DELETE FROM mobile_count_line WHERE session_id = ? AND product_id = ?`, [sessionId, productId]);
      const variance = countedQuantityBase - systemQuantityBase;
      this.storage.exec(
        `INSERT INTO mobile_count_line (session_id, product_id, counted_quantity_base, system_quantity_base, variance_base, counted_at, counted_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sessionId, productId, countedQuantityBase, systemQuantityBase, variance, now, countedBy],
      );
      return {
        session_id: sessionId,
        product_id: productId,
        counted_quantity_base: countedQuantityBase,
        system_quantity_base: systemQuantityBase,
        variance_base: variance,
        counted_at: now,
        counted_by: countedBy,
      };
    });
  }

  /** variance summary — the counter reviews this BEFORE completing. */
  variance(sessionId: string): Array<CountLineRow> {
    return this.storage.all<CountLineRow>(
      `SELECT * FROM mobile_count_line WHERE session_id = ? ORDER BY variance_base`,
      [sessionId],
    );
  }

  completeSession(sessionId: string, now: string = isoNow()): void {
    const session = this.storage.all<CountSessionRow>(`SELECT * FROM mobile_count_session WHERE id = ?`, [sessionId])[0];
    if (!session) throw new Error(`unknown count session ${sessionId}`);
    if (session.status !== 'open') throw new Error(`count session ${sessionId} is ${session.status}`);
    const lines = this.storage.all<CountLineRow>(`SELECT * FROM mobile_count_line WHERE session_id = ?`, [sessionId]);
    if (lines.length === 0) throw new Error('cannot complete a count session with no counted lines');
    this.storage.exec(`UPDATE mobile_count_session SET status = 'completed', completed_at = ? WHERE id = ?`, [now, sessionId]);
  }

  /** sessions completed but not yet accepted by the server. */
  pendingSessions(): CountSessionRow[] {
    return this.storage.all<CountSessionRow>(
      `SELECT * FROM mobile_count_session WHERE status IN ('completed','failed') ORDER BY created_at`,
    );
  }

  /**
   * Submit every pending session through the injected transport.
   * Idempotent by client_doc_id; failures keep the session queued with
   * the error recorded (never silently dropped).
   */
  async submitPending(transport: SubmissionTransport, now: string = isoNow()): Promise<{ submitted: number; failed: number }> {
    let submitted = 0;
    let failed = 0;
    for (const session of this.pendingSessions()) {
      const lines = this.storage.all<CountLineRow>(`SELECT * FROM mobile_count_line WHERE session_id = ?`, [session.id]);
      try {
        const ok = await transport.submit({
          warehouseId: session.warehouse_id,
          authority: session.authority,
          clientDocId: session.client_doc_id,
          lines: lines.map((l) => ({
            productId: l.product_id,
            countedQuantityBase: l.counted_quantity_base,
            systemQuantityBase: l.system_quantity_base,
          })),
        });
        if (ok) {
          this.storage.exec(`UPDATE mobile_count_session SET status = 'submitted', submit_attempts = submit_attempts + 1, last_error = NULL WHERE id = ?`, [session.id]);
          submitted += 1;
        } else {
          throw new Error('transport returned not-accepted');
        }
      } catch (err) {
        failed += 1;
        this.storage.exec(
          `UPDATE mobile_count_session SET status = 'failed', submit_attempts = submit_attempts + 1, last_error = ? WHERE id = ?`,
          [(err as Error).message.slice(0, 300), session.id],
        );
      }
    }
    void now;
    return { submitted, failed };
  }
}
