import { describe, it, expect } from 'vitest';
import { KeyboardWedgeScanner, SimulatedScanner, DEFAULT_SCANNER_CONFIG } from './scanner.js';

function collect() {
  const scans: Array<{ code: string; at: number; length: number }> = [];
  const rejects: Array<{ reason: string; raw: string }> = [];
  const scanner = new KeyboardWedgeScanner(DEFAULT_SCANNER_CONFIG, {
    onScan: (e) => scans.push({ code: e.code, at: e.at, length: e.length }),
    onReject: (r) => rejects.push({ reason: r.reason, raw: r.raw }),
  });
  return { scans, rejects, scanner };
}

describe('KeyboardWedgeScanner', () => {
  it('assembles a scan across keystroke chunks on the terminator', () => {
    const { scans, rejects, scanner } = collect();
    scanner.keys('6290', 1000);
    scanner.keys('4123', 1100);
    scanner.key('\r', 1200);
    expect(scans).toEqual([{ code: '62904123', at: 1200, length: 8 }]);
    expect(rejects).toHaveLength(0);
  });

  it('handles newline terminators and trims whitespace', () => {
    const { scans, scanner } = collect();
    scanner.keys(' ABC-123 ', 1000);
    scanner.key('\n', 1100);
    expect(scans).toEqual([{ code: 'ABC-123', at: 1100, length: 7 }]);
  });

  it('rejects scans shorter than the minimum and resets the buffer', () => {
    const { scans, rejects, scanner } = collect();
    scanner.keys('AB1', 1000);
    scanner.key('\r', 1100);
    expect(scans).toHaveLength(0);
    expect(rejects).toEqual([{ reason: 'too_short', raw: 'AB1' }]);
    // buffer is clean afterwards — the next scan is unaffected
    scanner.keys('62904123', 1200);
    scanner.key('\r', 1300);
    expect(scans).toHaveLength(1);
  });

  it('refuses runaway buffers instead of growing unbounded', () => {
    const { scans, rejects, scanner } = collect();
    scanner.keys('x'.repeat(65), 1000);
    expect(rejects).toEqual([{ reason: 'too_long', raw: 'x'.repeat(65) }]);
    scanner.key('\r', 1100);
    expect(scans).toHaveLength(0); // empty buffer → empty reject
  });

  it('suppresses duplicate triggers within the debounce window', () => {
    const { scans, scanner } = collect();
    scanner.keys('62904123\r', 1000);
    scanner.keys('62904123\r', 1100); // double-pull within 250ms
    expect(scans).toHaveLength(1);
    scanner.keys('62904123\r', 3000); // after the window → new scan
    expect(scans).toHaveLength(2);
  });
});

describe('SimulatedScanner', () => {
  it('delivers a complete scan in one call', () => {
    const scans: string[] = [];
    const s = new SimulatedScanner(DEFAULT_SCANNER_CONFIG, { onScan: (e) => scans.push(e.code) });
    s.scan('62904123', 1000);
    s.scan('ABC-9', 5000);
    expect(scans).toEqual(['62904123', 'ABC-9']);
  });
});
