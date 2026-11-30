import { describe, it, expect } from 'vitest';
import { InMemoryOfflineStorage } from '@idepot/offline';
import { MobileCountManager } from './stock-count.js';
import { MobileDeliveryManager } from './delivery.js';

describe('MobileCountManager (Directive 010 P5 — mobile stock counting)', () => {
  it('records counted lines against the snapshot and computes variances', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileCountManager(storage);
    const sessionId = mgr.openSession('wh-1', 'physical_count', '2026-11-30T09:00:00Z');
    mgr.recordLine(sessionId, 'prod-rice', 96, 100, 'Kofi', '2026-11-30T09:05:00Z');
    mgr.recordLine(sessionId, 'prod-oil', 51, 48, 'Kofi', '2026-11-30T09:06:00Z');
    const lines = mgr.variance(sessionId);
    // ordered by variance: rice −4 first, oil +3 second
    expect(lines[0]).toMatchObject({ product_id: 'prod-rice', variance_base: -4 });
    expect(lines[1]).toMatchObject({ product_id: 'prod-oil', variance_base: 3 });
  });

  it('re-counting a product replaces the line (last scan wins)', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileCountManager(storage);
    const sessionId = mgr.openSession('wh-1', 'physical_count');
    mgr.recordLine(sessionId, 'prod-rice', 90, 100, 'Kofi');
    mgr.recordLine(sessionId, 'prod-rice', 97, 100, 'Kofi');
    const lines = mgr.variance(sessionId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ counted_quantity_base: 97, variance_base: -3 });
  });

  it('refuses non-numeric or negative quantities and closed sessions', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileCountManager(storage);
    const sessionId = mgr.openSession('wh-1', 'physical_count');
    expect(() => mgr.recordLine(sessionId, 'p', -1, 5, 'Kofi')).toThrow('non-negative');
    expect(() => mgr.recordLine(sessionId, 'p', Number.NaN, 5, 'Kofi')).toThrow('non-negative');
    mgr.recordLine(sessionId, 'p', 5, 5, 'Kofi');
    mgr.completeSession(sessionId);
    expect(() => mgr.recordLine(sessionId, 'q', 1, 1, 'Kofi')).toThrow('completed');
  });

  it('cannot complete an empty session', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileCountManager(storage);
    const sessionId = mgr.openSession('wh-1', 'physical_count');
    expect(() => mgr.completeSession(sessionId)).toThrow('no counted lines');
  });

  it('queues submissions idempotently and records failures honestly', async () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileCountManager(storage);
    const good = mgr.openSession('wh-1', 'physical_count');
    mgr.recordLine(good, 'p1', 10, 12, 'Kofi');
    mgr.completeSession(good);
    const bad = mgr.openSession('wh-1', 'physical_count');
    mgr.recordLine(bad, 'p2', 4, 4, 'Kofi');
    mgr.completeSession(bad);

    let goodCalls = 0;
    const submittedPayloads: string[] = [];
    const badClientDocId = storage.all<{ client_doc_id: string }>(
      `SELECT client_doc_id FROM mobile_count_session WHERE id = ?`,
      [bad],
    )[0]!.client_doc_id;
    const result = await mgr.submitPending({
      submit: async (s) => {
        submittedPayloads.push(s.clientDocId);
        if (s.lines[0]!.productId === 'p2') return false; // server rejects this one
        goodCalls += 1;
        return true;
      },
    });
    expect(result).toEqual({ submitted: 1, failed: 1 });
    expect(goodCalls).toBe(1);

    // failed session stays queued with the error recorded; retry works
    const pending = mgr.pendingSessions();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(bad);
    const failedRow = storage.all<{ last_error: string | null }>(`SELECT last_error FROM mobile_count_session WHERE id = ?`, [bad])[0]!;
    expect(failedRow.last_error).toContain('not-accepted');

    const retry = await mgr.submitPending({ submit: async (s) => { submittedPayloads.push(s.clientDocId); return true; } });
    expect(retry).toEqual({ submitted: 1, failed: 0 });
    expect(mgr.pendingSessions()).toHaveLength(0);
    // idempotency: the same clientDocId was submitted both times, never duplicated
    expect(submittedPayloads.filter((id) => id === badClientDocId)).toHaveLength(2);
  });
});

describe('MobileDeliveryManager (Directive 010 P5 — delivery confirmation)', () => {
  const manifest = {
    transferId: 'tr-1',
    warehouseTo: 'wh-shop-2',
    driver: 'Yaw',
    vehicleRef: 'GT-123-20',
    lines: [
      { productId: 'prod-rice', dispatchedQuantityBase: 100 },
      { productId: 'prod-oil', dispatchedQuantityBase: 50 },
    ],
  };

  it('confirms lines, keeps shortfalls explicit and requires a receiver', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileDeliveryManager(storage);
    const id = mgr.start(manifest, '2026-11-30T08:00:00Z');
    mgr.confirmLine(id, 'prod-rice', 95, '2 bags torn in transit');
    expect(() => mgr.complete(id, '  ', null)).toThrow('receiver name is required');
    expect(() => mgr.complete(id, 'Ama', null)).toThrow('1 line(s) not yet confirmed');
    mgr.confirmLine(id, 'prod-oil', 50);
    mgr.complete(id, 'Ama Shop', 'signature-on-device');
    const rows = storage.all<{ status: string; receiver_name: string | null }>(
      `SELECT status, receiver_name FROM mobile_delivery WHERE id = ?`,
      [id],
    );
    expect(rows[0]!.status).toBe('completed');
    expect(rows[0]!.receiver_name).toBe('Ama Shop');
    const shortfall = storage.all<{ shortfall_base: number; note: string | null }>(
      `SELECT shortfall_base, note FROM mobile_delivery_line WHERE delivery_id = ? AND product_id = 'prod-rice'`,
      [id],
    )[0]!;
    expect(shortfall.shortfall_base).toBe(5);
    expect(shortfall.note).toContain('torn');
  });

  it('refuses delivering more than was dispatched (no stock from thin air)', () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileDeliveryManager(storage);
    const id = mgr.start(manifest);
    expect(() => mgr.confirmLine(id, 'prod-rice', 101)).toThrow('exceeds dispatched');
    expect(() => mgr.confirmLine(id, 'prod-ghost', 5)).toThrow('not on this dispatch manifest');
  });

  it('prevents duplicate delivery sessions for one transfer and syncs idempotently', async () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileDeliveryManager(storage);
    const id = mgr.start(manifest);
    expect(() => mgr.start(manifest)).toThrow('already exists');

    mgr.confirmLine(id, 'prod-rice', 100);
    mgr.confirmLine(id, 'prod-oil', 50);
    mgr.complete(id, 'Ama Shop', null);

    const confirmed: string[] = [];
    const result = await mgr.submitPending({
      confirm: async (payload) => {
        confirmed.push(payload.transferId);
        return payload.lines.every((l) => l.deliveredQuantityBase > 0);
      },
    });
    expect(result).toEqual({ submitted: 1, failed: 0 });
    expect(confirmed).toEqual(['tr-1']);
    expect(mgr.pending()).toHaveLength(0);
  });

  it('records transport failures and stays retryable', async () => {
    const storage = new InMemoryOfflineStorage();
    const mgr = new MobileDeliveryManager(storage);
    const id = mgr.start(manifest);
    mgr.confirmLine(id, 'prod-rice', 100);
    mgr.confirmLine(id, 'prod-oil', 50);
    mgr.complete(id, 'Ama', null);

    const first = await mgr.submitPending({ confirm: async () => { throw new Error('network unreachable'); } });
    expect(first).toEqual({ submitted: 0, failed: 1 });
    const row = storage.all<{ status: string; last_error: string | null; submit_attempts: number }>(
      `SELECT status, last_error, submit_attempts FROM mobile_delivery WHERE id = ?`,
      [id],
    )[0]!;
    expect(row.status).toBe('failed');
    expect(row.last_error).toBe('network unreachable');
    expect(row.submit_attempts).toBe(1);

    const second = await mgr.submitPending({ confirm: async () => true });
    expect(second).toEqual({ submitted: 1, failed: 0 });
  });
});
