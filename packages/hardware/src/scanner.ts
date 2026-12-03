/**
 * Barcode scanner adapter — Directive 010 Priority 5.
 *
 * Ghana depot terminals overwhelmingly use USB-HID "keyboard wedge"
 * scanners: the device is a keyboard that types the code and a terminator
 * (usually CR). This module turns keystroke streams into SCAN events with
 * bounded buffering, duplicate debouncing and malformed-input rejection.
 * It never interprets the code — product resolution stays with the caller
 * (POS cart, stock-count session), keeping the HAL intent-only.
 */

export interface ScannerConfig {
  /** keystrokes that terminate a scan (keyboard-wedge scanners usually send CR) */
  terminators: string[];
  /** reject scans shorter than this (dust/stray key presses) */
  minLength: number;
  /** reject scans longer than this (keyboard mashing) */
  maxLength: number;
  /** an identical code within this window is suppressed (double-triggers) */
  debounceMs: number;
}

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = {
  terminators: ['\r', '\n'],
  minLength: 4,
  maxLength: 64,
  debounceMs: 250,
};

export interface ScanEvent {
  code: string;
  at: number;
  /** character count of the raw scan (diagnostics) */
  length: number;
}

export interface RejectedScan {
  reason: 'too_short' | 'too_long' | 'empty';
  raw: string;
  at: number;
}

export interface ScannerEvents {
  onScan: (e: ScanEvent) => void;
  onReject?: (r: RejectedScan) => void;
}

/**
 * Keyboard-wedge scanner: feed keystrokes (e.g. from the webview keydown
 * handler), get clean scan events. Buffering, terminator handling and
 * debouncing are all local — no device driver needed in the sandbox.
 */
export class KeyboardWedgeScanner {
  private buffer = '';
  private lastScan: { code: string; at: number } | null = null;

  constructor(
    private readonly config: ScannerConfig = DEFAULT_SCANNER_CONFIG,
    private readonly events: ScannerEvents,
  ) {}

  /** feed one keystroke (printable char or terminator) */
  key(char: string, at: number = Date.now()): void {
    if (this.config.terminators.includes(char)) {
      this.finish(at);
      return;
    }
    // hard cap: refuse runaway buffers instead of growing without bound
    if (this.buffer.length + char.length > this.config.maxLength) {
      const raw = this.buffer;
      this.buffer = '';
      this.events.onReject?.({ reason: 'too_long', raw: raw + char, at });
      return;
    }
    this.buffer += char;
  }

  /** feed a chunk of keystrokes (scanner may deliver burst input) */
  keys(chunk: string, at: number = Date.now()): void {
    for (const ch of chunk) this.key(ch, at);
  }

  /** the operator pressed the scanner trigger with no buffered code */
  reset(at: number = Date.now()): void {
    if (this.buffer.length > 0) {
      const raw = this.buffer;
      this.buffer = '';
      this.events.onReject?.({ reason: raw.length === 0 ? 'empty' : raw.length < this.config.minLength ? 'too_short' : 'too_long', raw, at });
    }
  }

  private finish(at: number): void {
    const raw = this.buffer;
    this.buffer = '';
    const code = raw.trim();
    if (code.length === 0) {
      this.events.onReject?.({ reason: 'empty', raw, at });
      return;
    }
    if (code.length < this.config.minLength) {
      this.events.onReject?.({ reason: 'too_short', raw, at });
      return;
    }
    if (code.length > this.config.maxLength) {
      this.events.onReject?.({ reason: 'too_long', raw, at });
      return;
    }
    if (this.lastScan && this.lastScan.code === code && at - this.lastScan.at < this.config.debounceMs) {
      // duplicate trigger (double-pull) — silently suppressed, like real POS terminals
      this.lastScan = { code, at };
      return;
    }
    this.lastScan = { code, at };
    this.events.onScan({ code, at, length: code.length });
  }
}

/**
 * Simulated scanner for tests and browser/dev operation (B4: fully
 * functional without physical devices): scans a code directly.
 */
export class SimulatedScanner {
  private readonly wedge: KeyboardWedgeScanner;

  constructor(config: ScannerConfig, events: ScannerEvents) {
    this.wedge = new KeyboardWedgeScanner(config, events);
  }

  scan(code: string, at: number = Date.now()): void {
    this.wedge.keys(code, at);
    this.wedge.key(this.config.terminators[0] ?? '\r', at);
  }

  /** expose the config for diagnostics */
  get config(): ScannerConfig {
    return (this.wedge as unknown as { config: ScannerConfig }).config;
  }
}
