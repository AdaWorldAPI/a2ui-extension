/**
 * A2UI Caster — Remote Desktop over 64-bit Bidirectional Stream
 * 
 * The caster reuses the exact same A2UIFrame protocol:
 * - User mouse/keyboard → packed into button bits (upstream)
 * - Server screen deltas → packed into behavior bits + payload (downstream)
 * 
 * This makes remote desktop a ZERO-COST addition to the protocol.
 * The frame just sets BHV.CASTER_FRAME and attaches pixel data.
 * 
 * Dirty rect encoding: only changed screen regions are transmitted.
 * Codec: zstd or lz4 for pixel data, webp for keyframes.
 */

import { A2UIFrame, BTN, BHV } from '../protocol/frame';

// ═══════════════════════════════════════════════════════════════
// Caster Input Packing
// ═══════════════════════════════════════════════════════════════

/**
 * Pack mouse position into a 64-bit frame.
 * 
 * Layout (reusing button bits for mouse when META is set):
 *   bit 32: META (signals "this is mouse data")
 *   bits 63..48: X position (16 bits = 0..65535)
 *   bits 47..32: Y position (16 bits = 0..65535) 
 *   bits 31..0:  mouse buttons + modifiers
 *     bit 31: left click
 *     bit 30: right click  
 *     bit 29: middle click
 *     bit 28: scroll up
 *     bit 27: scroll down
 *     bit 26: shift
 *     bit 25: ctrl
 *     bit 24: alt
 */
export function packMouseFrame(
  x: number, y: number,
  buttons: { left?: boolean; right?: boolean; middle?: boolean },
  scroll?: number,
  modifiers?: { shift?: boolean; ctrl?: boolean; alt?: boolean }
): A2UIFrame {
  let bits = 0n;
  
  // Pack position into high 32 bits
  const px = BigInt(Math.min(65535, Math.max(0, x)));
  const py = BigInt(Math.min(65535, Math.max(0, y)));
  bits |= (px << 48n);
  bits |= (py << 32n);
  
  // Mouse buttons in low 32
  if (buttons.left) bits |= (1n << 31n);
  if (buttons.right) bits |= (1n << 30n);
  if (buttons.middle) bits |= (1n << 29n);
  if (scroll && scroll > 0) bits |= (1n << 28n);
  if (scroll && scroll < 0) bits |= (1n << 27n);
  if (modifiers?.shift) bits |= (1n << 26n);
  if (modifiers?.ctrl) bits |= (1n << 25n);
  if (modifiers?.alt) bits |= (1n << 24n);
  
  // Set META to signal caster input mode
  bits |= (1n << 32n);
  
  return A2UIFrame.from(bits);
}

/**
 * Pack keyboard input into a frame.
 * Uses low 8 bits for keycode, bit 23 for keydown/keyup.
 */
export function packKeyFrame(
  keyCode: number,
  down: boolean,
  modifiers?: { shift?: boolean; ctrl?: boolean; alt?: boolean }
): A2UIFrame {
  let bits = 0n;
  
  // META flag
  bits |= (1n << 32n);
  
  // Keycode in bits 7..0
  bits |= BigInt(keyCode & 0xFF);
  
  // Key state
  if (down) bits |= (1n << 23n);
  
  // Modifiers
  if (modifiers?.shift) bits |= (1n << 26n);
  if (modifiers?.ctrl) bits |= (1n << 25n);
  if (modifiers?.alt) bits |= (1n << 24n);
  
  return A2UIFrame.from(bits);
}

// ═══════════════════════════════════════════════════════════════
// Caster Renderer
// ═══════════════════════════════════════════════════════════════

export class CasterRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private width: number;
  private height: number;
  private keyframeBuffer: ImageData | null = null;
  
  constructor(container: HTMLElement, width = 1920, height = 1080) {
    this.width = width;
    this.height = height;
    
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.canvas.style.width = '100%';
    this.canvas.style.height = 'auto';
    this.canvas.style.cursor = 'none'; // hide local cursor
    container.appendChild(this.canvas);
    
    this.ctx = this.canvas.getContext('2d')!;
    this.setupInputCapture();
  }
  
  /** Apply a keyframe (full screen) */
  applyKeyframe(rgba: ArrayBuffer, w: number, h: number): void {
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;
    
    const imageData = new ImageData(
      new Uint8ClampedArray(rgba),
      w, h
    );
    this.ctx.putImageData(imageData, 0, 0);
    this.keyframeBuffer = imageData;
  }
  
  /** Apply dirty rects (delta update) */
  applyDelta(rects: Array<{ x: number; y: number; w: number; h: number; data: ArrayBuffer }>): void {
    for (const rect of rects) {
      const imageData = new ImageData(
        new Uint8ClampedArray(rect.data),
        rect.w, rect.h
      );
      this.ctx.putImageData(imageData, rect.x, rect.y);
    }
  }
  
  /** Render remote cursor */
  drawCursor(x: number, y: number): void {
    this.ctx.save();
    this.ctx.fillStyle = '#00ff88';
    this.ctx.beginPath();
    this.ctx.arc(x, y, 4, 0, Math.PI * 2);
    this.ctx.fill();
    this.ctx.restore();
  }
  
  // ─── Input Capture ──────────────────────────────────────
  
  private onInput: ((frame: A2UIFrame) => void) | null = null;
  
  /** Register input handler (sends frames upstream) */
  captureInput(handler: (frame: A2UIFrame) => void): void {
    this.onInput = handler;
  }
  
  private setupInputCapture(): void {
    this.canvas.addEventListener('mousemove', (e) => {
      if (!this.onInput) return;
      const rect = this.canvas.getBoundingClientRect();
      const scaleX = this.width / rect.width;
      const scaleY = this.height / rect.height;
      const x = Math.round((e.clientX - rect.left) * scaleX);
      const y = Math.round((e.clientY - rect.top) * scaleY);
      this.onInput(packMouseFrame(x, y, {}));
    });
    
    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.onInput) return;
      const rect = this.canvas.getBoundingClientRect();
      const scaleX = this.width / rect.width;
      const scaleY = this.height / rect.height;
      const x = Math.round((e.clientX - rect.left) * scaleX);
      const y = Math.round((e.clientY - rect.top) * scaleY);
      this.onInput(packMouseFrame(x, y, {
        left: e.button === 0,
        right: e.button === 2,
        middle: e.button === 1,
      }));
    });
    
    this.canvas.addEventListener('wheel', (e) => {
      if (!this.onInput) return;
      this.onInput(packMouseFrame(0, 0, {}, e.deltaY));
    });
    
    // Keyboard (when canvas focused)
    this.canvas.tabIndex = 0;
    this.canvas.addEventListener('keydown', (e) => {
      if (!this.onInput) return;
      e.preventDefault();
      this.onInput(packKeyFrame(e.keyCode, true, {
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
      }));
    });
    
    this.canvas.addEventListener('keyup', (e) => {
      if (!this.onInput) return;
      e.preventDefault();
      this.onInput(packKeyFrame(e.keyCode, false));
    });
    
    // Prevent context menu
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  
  destroy(): void {
    this.canvas.remove();
    this.onInput = null;
  }
}
