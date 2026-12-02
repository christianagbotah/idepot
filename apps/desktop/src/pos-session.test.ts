import { describe, it, expect } from 'vitest';
import { InMemoryOfflineStorage } from '@idepot/offline';
import { PosTerminalSession, type ReplicaProduct } from './pos-session.js';

const rice: ReplicaProduct = {
  product_id: 'p-rice',
  code: 'RICE5KG',
  name: 'Rice 5kg',
  unit_price: '85.00',
  on_hand_base: 40,
};
const oil: ReplicaProduct = {
  product_id: 'p-oil',
  code: 'OIL1L',
  name: 'Cooking Oil 1L',
  unit_price: '32.50',
  on_hand_base: 100,
};

function makeSession(): PosTerminalSession {
  const s = new PosTerminalSession(new InMemoryOfflineStorage(), 'DEV-01', 'shift-1');
  const queued: unknown[] = [];
  s.onOutbox((payload) => queued.push(payload));
  // attach for assertions via a side channel
  (s as unknown as { queued: unknown[] }).queued = queued;
  s.loadReplica([rice, oil]);
  return s;
}

describe('PosTerminalSession (Directive 010 P5 — desktop POS)', () => {
  it('adds scanned lines to the cart with replica pricing', () => {
    const s = makeSession();
    s.keys('RICE5KG\r', 1_000);
    s.keys('RICE5KG\r', 1_600); // deliberate re-scan outside the debounce window → qty 2
    s.keys('OIL1L\r', 2_200);
    const cart = s.cart();
    expect(cart).toHaveLength(2);
    expect(cart[0]).toMatchObject({ code: 'RICE5KG', quantityBase: 2, unitPrice: '85.00' });
    expect(s.total()).toBe('202.50'); // 2×85 + 32.50
  });

  it('accumulates manual quantities and refuses overselling the replica', () => {
    const s = makeSession();
    s.addLine(rice, 10);
    s.addLine(rice, 5);
    expect(s.cart()[0]!.quantityBase).toBe(15);
    expect(() => s.addLine(oil, 101)).toThrow('exceeds replica on-hand');
  });

  it('reports unknown barcodes without corrupting the cart', () => {
    let unknown = '';
    const storage = new InMemoryOfflineStorage();
    const s = new PosTerminalSession(storage, 'DEV-01', 'shift-1', { onUnknownBarcode: (c) => { unknown = c; } });
    s.loadReplica([rice]);
    s.keys('GHOST999\r');
    expect(unknown).toBe('GHOST999');
    expect(s.cart()).toHaveLength(0);
  });

  it('queues an idempotent sale.create with exact change computation', () => {
    const s = makeSession();
    s.keys('RICE5KG\r', 1_000);
    s.keys('OIL1L\r', 2_000); // 85 + 32.50 = 117.50
    const result = s.checkout(
      [
        { method: 'cash', amount: '120.00' },
      ],
      null,
      '2026-11-30T10:00:00Z',
    );
    expect(result.total).toBe('117.50');
    expect(result.changeDue).toBe('2.50');
    const queued = (s as unknown as { queued: unknown[] }).queued as Array<Record<string, unknown>>;
    expect(queued).toHaveLength(1);
    expect(queued[0]!.type).toBe('sale.create');
    expect((queued[0]!.cart as Array<Record<string, unknown>>)[0]!.quantityBase).toBe('1.000000');
  });

  it('applies the same tender rules as the server (credit-only sale with no customer deposit fails)', () => {
    const s = makeSession();
    s.keys('RICE5KG\r');
    expect(() =>
      s.checkout([{ method: 'credit', amount: '85.00' }], 'cust-1'),
    ).toThrow(/credit/);
  });

  it('refuses checkout with an empty cart and refuses closing with lines', () => {
    const s = makeSession();
    expect(() => s.checkout([{ method: 'cash', amount: '10.00' }], null)).toThrow('cart is empty');
    s.keys('RICE5KG\r');
    expect(() => s.close()).toThrow('cart not empty');
    // clear the cart via storage (the UI offers "clear cart")
    s.addLine(rice, 1);
    expect(s.status()).toBe('open');
  });

  it('closes cleanly after checkout and refuses further sales', () => {
    const s = makeSession();
    s.keys('RICE5KG\r');
    s.checkout([{ method: 'cash', amount: '85.00' }], null);
    // cart is not auto-cleared by checkout in this engine (server confirms first);
    // closing still requires explicit clearing — documented behaviour:
    const storage = (s as unknown as { storage: { exec: (sql: string, params?: unknown[]) => number } }).storage;
    storage.exec(`DELETE FROM pos_cart_line WHERE session_id = ?`, [s.sessionId]);
    s.close();
    expect(s.status()).toBe('closed');
    expect(() => s.addLine(rice, 1)).toThrow('closed');
  });
});
