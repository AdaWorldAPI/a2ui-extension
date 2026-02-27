/**
 * A2UI 64-bit Bidirectional Frame Codec
 * 
 * Layout:
 *   ┌──────────────────────┬──────────────────────┐
 *   │  bits 63..32 (high)  │  bits 31..0 (low)    │
 *   │  32 UI BUTTONS       │  32 UI BEHAVIORS     │
 *   │  (user → server)     │  (server → client)   │
 *   └──────────────────────┴──────────────────────┘
 * 
 * Uses BigInt for full 64-bit precision in JS.
 * CAM-addressable: every frame IS its own content address.
 */

// ═══════════════════════════════════════════════════════════════
// BUTTON BITS (63..32) — User Input
// ═══════════════════════════════════════════════════════════════

export const BTN = {
  EXEC:        63n, CANCEL:      62n, NAV_UP:      61n, NAV_DOWN:    60n,
  NAV_LEFT:    59n, NAV_RIGHT:   58n, SELECT:      57n, CONTEXT:     56n,
  ZOOM_IN:     55n, ZOOM_OUT:    54n, FILTER:      53n, SEARCH:      52n,
  REFRESH:     51n, PIN:         50n, SHARE:       49n, EDIT:        48n,
  DELETE:      47n, CREATE:      46n, UNDO:        45n, REDO:        44n,
  COPY:        43n, PASTE:       42n, LINK:        41n, UNLINK:      40n,
  GROUP:       39n, UNGROUP:     38n, LAYOUT:      37n, FULLSCREEN:  36n,
  CAST_START:  35n, CAST_STOP:   34n, VOICE:       33n, META:        32n,
} as const;

// ═══════════════════════════════════════════════════════════════
// BEHAVIOR BITS (31..0) — Renderer State
// ═══════════════════════════════════════════════════════════════

export const BHV = {
  RENDER_GRAPH:    31n, RENDER_TABLE:    30n, RENDER_TREE:     29n,
  RENDER_TIMELINE: 28n, RENDER_MAP:      27n, RENDER_CUSTOM:   26n,
  ANIMATE:         25n, HIGHLIGHT:       24n, DIM_OTHERS:      23n,
  EXPAND:          22n, COLLAPSE:        21n, TOAST:           20n,
  MODAL:           19n, SIDEBAR:         18n, TOOLTIP:         17n,
  LOADING:         16n, ERROR:           15n, SUCCESS:         14n,
  BADGE:           13n, SCROLL_TO:       12n, FOCUS:           11n,
  BLUR:            10n, RESIZE:           9n, THEME_SWAP:       8n,
  LAYOUT_SHIFT:     7n, DATA_READY:       6n, STREAM_START:     5n,
  STREAM_END:       4n, CASTER_FRAME:     3n, CAM_HIT:          2n,
  HEARTBEAT:        1n, ACK:              0n,
} as const;

// ═══════════════════════════════════════════════════════════════
// Frame Builder
// ═══════════════════════════════════════════════════════════════

export class A2UIFrame {
  private bits: bigint = 0n;
  
  /** Set a button bit (63..32) */
  btn(bit: bigint): this {
    this.bits |= (1n << bit);
    return this;
  }
  
  /** Set a behavior bit (31..0) */
  bhv(bit: bigint): this {
    this.bits |= (1n << bit);
    return this;
  }
  
  /** Clear a bit */
  clear(bit: bigint): this {
    this.bits &= ~(1n << bit);
    return this;
  }
  
  /** Test if bit is set */
  has(bit: bigint): boolean {
    return (this.bits & (1n << bit)) !== 0n;
  }
  
  /** Get raw 64-bit value */
  raw(): bigint { return this.bits; }
  
  /** Get buttons half (high 32) */
  buttons(): number { return Number((this.bits >> 32n) & 0xFFFFFFFFn); }
  
  /** Get behaviors half (low 32) */
  behaviors(): number { return Number(this.bits & 0xFFFFFFFFn); }
  
  /** Pack to 8-byte ArrayBuffer */
  pack(): ArrayBuffer {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setBigUint64(0, this.bits, false); // big-endian
    return buf;
  }
  
  /** Unpack from 8-byte ArrayBuffer */
  static unpack(buf: ArrayBuffer): A2UIFrame {
    const f = new A2UIFrame();
    const view = new DataView(buf);
    f.bits = view.getBigUint64(0, false);
    return f;
  }
  
  /** From raw bigint */
  static from(raw: bigint): A2UIFrame {
    const f = new A2UIFrame();
    f.bits = raw;
    return f;
  }
  
  /** Combine buttons + behaviors from separate uint32s */
  static compose(buttons: number, behaviors: number): A2UIFrame {
    const f = new A2UIFrame();
    f.bits = (BigInt(buttons) << 32n) | BigInt(behaviors);
    return f;
  }
  
  // ─── CAM Integration ──────────────────────────────────────
  
  /** 
   * XOR bind two frames (self-inverse, like dragonfly)
   * frameA.bind(frameB).bind(frameB) === frameA
   */
  bind(other: A2UIFrame): A2UIFrame {
    return A2UIFrame.from(this.bits ^ other.bits);
  }
  
  /**
   * Hamming distance between two frames
   * Returns 0-64 (number of differing bits)
   */
  hamming(other: A2UIFrame): number {
    let xor = this.bits ^ other.bits;
    let count = 0;
    while (xor > 0n) {
      count += Number(xor & 1n);
      xor >>= 1n;
    }
    return count;
  }
  
  /**
   * 48-bit CAM fingerprint (compatible with dragonfly)
   * Folds 64 → 48 via XOR of high 16 with low 48
   */
  fingerprint(): bigint {
    const high16 = (this.bits >> 48n) & 0xFFFFn;
    const low48 = this.bits & 0xFFFFFFFFFFFFn;
    return low48 ^ (high16 << 32n);
  }
  
  /** Hex string of fingerprint (12 chars) */
  fingerprintHex(): string {
    return this.fingerprint().toString(16).padStart(12, '0');
  }
  
  // ─── Debug ────────────────────────────────────────────────
  
  /** Pretty-print active bits */
  toString(): string {
    const active: string[] = [];
    for (const [name, bit] of Object.entries(BTN)) {
      if (this.has(bit)) active.push(`BTN.${name}`);
    }
    for (const [name, bit] of Object.entries(BHV)) {
      if (this.has(bit)) active.push(`BHV.${name}`);
    }
    return `A2UIFrame(0x${this.bits.toString(16).padStart(16, '0')}) [${active.join(', ')}]`;
  }
  
  /** Binary visualization */
  toBinary(): string {
    const b = this.bits.toString(2).padStart(64, '0');
    return `BUTTONS: ${b.slice(0, 32)}\nBEHAVS: ${b.slice(32)}`;
  }
}

// ═══════════════════════════════════════════════════════════════
// Frame Stream Codec (for gRPC-Web wire format)
// ═══════════════════════════════════════════════════════════════

export class FrameCodec {
  /**
   * Encode a sequence of frames into a packed binary stream
   * Format: [seq:uint64][ts:uint64][frame:uint64] × N = 24 bytes per frame
   */
  static encode(frames: Array<{ seq: bigint; ts: bigint; frame: A2UIFrame }>): ArrayBuffer {
    const buf = new ArrayBuffer(frames.length * 24);
    const view = new DataView(buf);
    frames.forEach((f, i) => {
      const off = i * 24;
      view.setBigUint64(off, f.seq, false);
      view.setBigUint64(off + 8, f.ts, false);
      view.setBigUint64(off + 16, f.frame.raw(), false);
    });
    return buf;
  }
  
  /**
   * Decode packed binary stream back to frames
   */
  static decode(buf: ArrayBuffer): Array<{ seq: bigint; ts: bigint; frame: A2UIFrame }> {
    const view = new DataView(buf);
    const count = buf.byteLength / 24;
    const result = [];
    for (let i = 0; i < count; i++) {
      const off = i * 24;
      result.push({
        seq: view.getBigUint64(off, false),
        ts: view.getBigUint64(off + 8, false),
        frame: A2UIFrame.from(view.getBigUint64(off + 16, false)),
      });
    }
    return result;
  }
}

// ═══════════════════════════════════════════════════════════════
// Button → Behavior Router (thin client logic)
// ═══════════════════════════════════════════════════════════════

export type FrameHandler = (frame: A2UIFrame) => A2UIFrame | null;

/**
 * Default client-side routing table:
 * Maps button presses to immediate local behaviors
 * (server can override via downstream frames)
 */
export const DEFAULT_ROUTES: Record<string, bigint[]> = {
  // Navigation triggers loading + focus
  'NAV_UP':    [BHV.SCROLL_TO, BHV.FOCUS],
  'NAV_DOWN':  [BHV.SCROLL_TO, BHV.FOCUS],
  'NAV_LEFT':  [BHV.SCROLL_TO, BHV.FOCUS],
  'NAV_RIGHT': [BHV.SCROLL_TO, BHV.FOCUS],
  
  // Selection triggers highlight
  'SELECT':    [BHV.HIGHLIGHT],
  'CONTEXT':   [BHV.MODAL],
  
  // Zoom triggers animation + layout
  'ZOOM_IN':   [BHV.ANIMATE, BHV.EXPAND, BHV.LAYOUT_SHIFT],
  'ZOOM_OUT':  [BHV.ANIMATE, BHV.COLLAPSE, BHV.LAYOUT_SHIFT],
  
  // Data ops trigger loading → success/error
  'EXEC':      [BHV.LOADING],
  'REFRESH':   [BHV.LOADING],
  'SEARCH':    [BHV.SIDEBAR, BHV.FOCUS],
  'FILTER':    [BHV.LOADING, BHV.ANIMATE],
  
  // Layout cycling
  'LAYOUT':    [BHV.LAYOUT_SHIFT, BHV.ANIMATE],
  'FULLSCREEN': [BHV.RESIZE],
  
  // Caster
  'CAST_START': [BHV.STREAM_START, BHV.CASTER_FRAME],
  'CAST_STOP':  [BHV.STREAM_END],
};

/**
 * Apply default routes: given a button frame, return behavior frame
 */
export function routeButtons(input: A2UIFrame): A2UIFrame {
  const response = new A2UIFrame();
  for (const [btnName, bhvBits] of Object.entries(DEFAULT_ROUTES)) {
    const btnBit = BTN[btnName as keyof typeof BTN];
    if (btnBit !== undefined && input.has(btnBit)) {
      bhvBits.forEach(b => response.bhv(b));
    }
  }
  return response;
}
