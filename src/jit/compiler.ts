/**
 * A2UI JIT Compiler
 * 
 * Treats the 64-bit frame as a RISC-like instruction set.
 * Compiles sequences of frames into optimized render pipelines at runtime.
 * 
 * The key insight: frames aren't messages — they're OPCODES.
 * A sequence of frames is a PROGRAM. The JIT compiles that program
 * into batched WebGL/WebGPU draw calls, eliminating per-frame overhead.
 * 
 * ┌──────────┐    ┌──────────┐    ┌───────────┐    ┌──────────┐
 * │ gRPC     │───►│ Frame    │───►│ JIT       │───►│ Native   │
 * │ Stream   │    │ Buffer   │    │ Compiler  │    │ GPU Calls│
 * └──────────┘    └──────────┘    └───────────┘    └──────────┘
 *                  ring buffer     hot path         WebGPU /
 *                  64 frames       detection        WebGL2
 * 
 * Hot path detection:
 *   If frames [A, B, C] repeat > threshold, compile to single batch.
 *   Uses CAM fingerprinting — same fingerprint = same compiled path.
 * 
 * This is how a Chrome extension becomes a game engine.
 */

import { A2UIFrame, BTN, BHV } from '../protocol/frame';

// ═══════════════════════════════════════════════════════════════
// Instruction Set Architecture
// ═══════════════════════════════════════════════════════════════

/**
 * An A2UI "instruction" is a 64-bit frame interpreted as an opcode.
 * 
 * The JIT recognizes patterns:
 * 
 *   EXEC + RENDER_GRAPH + DATA_READY     → "load and render graph"
 *   NAV_UP + ANIMATE + SCROLL_TO         → "smooth scroll up"  
 *   CAST_START + STREAM_START + CASTER   → "begin remote desktop"
 *   CREATE + RENDER_CUSTOM + ANIMATE     → "spawn entity with animation"
 *   DELETE + ANIMATE + LAYOUT_SHIFT      → "destroy with physics"
 *   SELECT + HIGHLIGHT + EXPAND          → "inspect node"
 *
 * Sequences compile to batched operations:
 *   [NAV_UP, NAV_UP, NAV_UP]            → "scroll(3 * step)"
 *   [CREATE, CREATE, CREATE]             → "batch_spawn(3)"
 *   [SELECT, LINK, SELECT]              → "create_edge(a, b)"
 */

export type CompiledOp = 
  | { type: 'noop' }
  | { type: 'render'; mode: string; data?: unknown }
  | { type: 'batch_render'; mode: string; count: number; data?: unknown[] }
  | { type: 'transform'; target: string; dx: number; dy: number; dz: number }
  | { type: 'batch_transform'; transforms: Array<{ target: string; dx: number; dy: number; dz: number }> }
  | { type: 'spawn'; entity: string; position: [number, number, number] }
  | { type: 'batch_spawn'; entities: Array<{ entity: string; position: [number, number, number] }> }
  | { type: 'destroy'; target: string }
  | { type: 'batch_destroy'; targets: string[] }
  | { type: 'state_change'; key: string; value: unknown }
  | { type: 'gpu_call'; shader: string; uniforms: Record<string, number>; vertices: number }
  | { type: 'caster_blit'; rects: number }
  | { type: 'sequence'; ops: CompiledOp[] };

// ═══════════════════════════════════════════════════════════════
// Frame Pattern Matcher
// ═══════════════════════════════════════════════════════════════

interface Pattern {
  /** Bits that MUST be set */
  required: bigint;
  /** Bits that MUST NOT be set */
  forbidden: bigint;
  /** Compiled operation to emit */
  emit: (frame: A2UIFrame, context: JITContext) => CompiledOp;
  /** Priority (higher = matched first) */
  priority: number;
}

const PATTERNS: Pattern[] = [
  // ─── Render Operations ───────────────────────────────
  {
    required: (1n << BTN.EXEC) | (1n << BHV.RENDER_GRAPH) | (1n << BHV.DATA_READY),
    forbidden: 0n,
    priority: 100,
    emit: (_, ctx) => ({ type: 'render', mode: 'graph', data: ctx.pendingData }),
  },
  {
    required: (1n << BTN.EXEC) | (1n << BHV.RENDER_TABLE) | (1n << BHV.DATA_READY),
    forbidden: 0n,
    priority: 100,
    emit: (_, ctx) => ({ type: 'render', mode: 'table', data: ctx.pendingData }),
  },
  
  // ─── Navigation (batchable) ──────────────────────────
  {
    required: (1n << BTN.NAV_UP),
    forbidden: (1n << BTN.META),  // META = caster mouse mode
    priority: 50,
    emit: () => ({ type: 'transform', target: 'camera', dx: 0, dy: 1, dz: 0 }),
  },
  {
    required: (1n << BTN.NAV_DOWN),
    forbidden: (1n << BTN.META),
    priority: 50,
    emit: () => ({ type: 'transform', target: 'camera', dx: 0, dy: -1, dz: 0 }),
  },
  {
    required: (1n << BTN.NAV_LEFT),
    forbidden: (1n << BTN.META),
    priority: 50,
    emit: () => ({ type: 'transform', target: 'camera', dx: -1, dy: 0, dz: 0 }),
  },
  {
    required: (1n << BTN.NAV_RIGHT),
    forbidden: (1n << BTN.META),
    priority: 50,
    emit: () => ({ type: 'transform', target: 'camera', dx: 1, dy: 0, dz: 0 }),
  },
  
  // ─── Entity Operations ───────────────────────────────
  {
    required: (1n << BTN.CREATE) | (1n << BHV.ANIMATE),
    forbidden: 0n,
    priority: 80,
    emit: (_, ctx) => ({ type: 'spawn', entity: ctx.selectedEntity || 'block', position: ctx.cursor }),
  },
  {
    required: (1n << BTN.DELETE) | (1n << BHV.ANIMATE),
    forbidden: 0n,
    priority: 80,
    emit: (_, ctx) => ({ type: 'destroy', target: ctx.selectedTarget || '' }),
  },
  
  // ─── Selection & Inspection ──────────────────────────
  {
    required: (1n << BTN.SELECT) | (1n << BHV.HIGHLIGHT) | (1n << BHV.EXPAND),
    forbidden: 0n,
    priority: 70,
    emit: (_, ctx) => ({ type: 'state_change', key: 'inspect', value: ctx.selectedTarget }),
  },
  
  // ─── Edge Creation (SELECT → LINK → SELECT) ─────────
  {
    required: (1n << BTN.LINK),
    forbidden: 0n,
    priority: 90,
    emit: (_, ctx) => ({ type: 'state_change', key: 'link_mode', value: true }),
  },
  
  // ─── Caster ──────────────────────────────────────────
  {
    required: (1n << BHV.CASTER_FRAME),
    forbidden: 0n,
    priority: 200, // highest priority
    emit: () => ({ type: 'caster_blit', rects: 0 }),
  },
  
  // ─── Zoom → LOD transition ───────────────────────────
  {
    required: (1n << BTN.ZOOM_IN) | (1n << BHV.ANIMATE),
    forbidden: 0n,
    priority: 60,
    emit: () => ({ type: 'state_change', key: 'lod', value: 'increase' }),
  },
  {
    required: (1n << BTN.ZOOM_OUT) | (1n << BHV.ANIMATE),
    forbidden: 0n,
    priority: 60,
    emit: () => ({ type: 'state_change', key: 'lod', value: 'decrease' }),
  },
  
  // ─── Heartbeat → noop ────────────────────────────────
  {
    required: (1n << BHV.HEARTBEAT),
    forbidden: 0n,
    priority: 1,
    emit: () => ({ type: 'noop' }),
  },
].sort((a, b) => b.priority - a.priority);

// ═══════════════════════════════════════════════════════════════
// JIT Compiler
// ═══════════════════════════════════════════════════════════════

interface JITContext {
  pendingData: unknown;
  selectedEntity: string;
  selectedTarget: string;
  cursor: [number, number, number];
  frameCount: number;
}

interface CompiledTrace {
  fingerprint: string;
  ops: CompiledOp[];
  hitCount: number;
  lastUsed: number;
  /** Optimized: repeated ops batched */
  optimized: CompiledOp[];
}

export class A2UIJIT {
  private traceBuffer: A2UIFrame[] = [];
  private traceCache = new Map<string, CompiledTrace>();
  private context: JITContext;
  
  // Tuning
  private readonly TRACE_WINDOW = 8;     // frames per trace
  private readonly HOT_THRESHOLD = 3;    // repeats before optimization
  private readonly CACHE_MAX = 256;      // max cached traces
  
  constructor() {
    this.context = {
      pendingData: null,
      selectedEntity: 'block',
      selectedTarget: '',
      cursor: [0, 0, 0],
      frameCount: 0,
    };
  }
  
  /**
   * Feed a frame to the JIT. Returns compiled operations.
   * 
   * The JIT works in two modes:
   * 1. INTERPRET: match single frame against patterns, emit op immediately
   * 2. COMPILE: detect repeated sequences, batch into optimized traces
   */
  execute(frame: A2UIFrame): CompiledOp[] {
    this.context.frameCount++;
    
    // Add to trace buffer
    this.traceBuffer.push(frame);
    if (this.traceBuffer.length > this.TRACE_WINDOW) {
      this.traceBuffer.shift();
    }
    
    // Check trace cache first (JIT hot path)
    const traceKey = this.traceFingerprint();
    const cached = this.traceCache.get(traceKey);
    if (cached && cached.hitCount >= this.HOT_THRESHOLD) {
      cached.hitCount++;
      cached.lastUsed = Date.now();
      return cached.optimized;
    }
    
    // Interpret single frame
    const op = this.interpret(frame);
    
    // Record in trace
    if (cached) {
      cached.hitCount++;
      cached.ops.push(op);
      if (cached.hitCount === this.HOT_THRESHOLD) {
        // Compile hot trace
        cached.optimized = this.optimize(cached.ops);
      }
    } else {
      this.traceCache.set(traceKey, {
        fingerprint: traceKey,
        ops: [op],
        hitCount: 1,
        lastUsed: Date.now(),
        optimized: [op],
      });
    }
    
    // Evict cold traces
    if (this.traceCache.size > this.CACHE_MAX) {
      this.evictCold();
    }
    
    return [op];
  }
  
  /**
   * Interpret a single frame against pattern table
   */
  private interpret(frame: A2UIFrame): CompiledOp {
    const raw = frame.raw();
    
    for (const pattern of PATTERNS) {
      // Check required bits
      if ((raw & pattern.required) !== pattern.required) continue;
      // Check forbidden bits
      if (pattern.forbidden && (raw & pattern.forbidden) !== 0n) continue;
      // Match!
      return pattern.emit(frame, this.context);
    }
    
    return { type: 'noop' };
  }
  
  /**
   * Optimize a sequence of ops by batching
   * 
   * [transform(0,1,0), transform(0,1,0), transform(0,1,0)]
   *   → batch_transform([{dx:0, dy:3, dz:0}])
   * 
   * [spawn("block", [1,0,0]), spawn("block", [2,0,0])]
   *   → batch_spawn([{...}, {...}])
   */
  private optimize(ops: CompiledOp[]): CompiledOp[] {
    if (ops.length <= 1) return ops;
    
    const result: CompiledOp[] = [];
    let i = 0;
    
    while (i < ops.length) {
      const op = ops[i];
      
      // Batch consecutive transforms
      if (op.type === 'transform') {
        let dx = op.dx, dy = op.dy, dz = op.dz;
        let j = i + 1;
        while (j < ops.length && ops[j].type === 'transform' && (ops[j] as any).target === op.target) {
          const next = ops[j] as typeof op;
          dx += next.dx; dy += next.dy; dz += next.dz;
          j++;
        }
        if (j - i > 1) {
          result.push({ type: 'batch_transform', transforms: [{ target: op.target, dx, dy, dz }] });
        } else {
          result.push(op);
        }
        i = j;
        continue;
      }
      
      // Batch consecutive spawns
      if (op.type === 'spawn') {
        const spawns: Array<{ entity: string; position: [number, number, number] }> = [
          { entity: op.entity, position: op.position }
        ];
        let j = i + 1;
        while (j < ops.length && ops[j].type === 'spawn') {
          const next = ops[j] as typeof op;
          spawns.push({ entity: next.entity, position: next.position });
          j++;
        }
        if (spawns.length > 1) {
          result.push({ type: 'batch_spawn', entities: spawns });
        } else {
          result.push(op);
        }
        i = j;
        continue;
      }
      
      // Batch consecutive destroys
      if (op.type === 'destroy') {
        const targets = [op.target];
        let j = i + 1;
        while (j < ops.length && ops[j].type === 'destroy') {
          targets.push((ops[j] as typeof op).target);
          j++;
        }
        if (targets.length > 1) {
          result.push({ type: 'batch_destroy', targets });
        } else {
          result.push(op);
        }
        i = j;
        continue;
      }
      
      // Skip noops
      if (op.type === 'noop') {
        i++;
        continue;
      }
      
      result.push(op);
      i++;
    }
    
    return result;
  }
  
  /**
   * Fingerprint the current trace buffer using CAM
   * XOR-folds all frames in the window
   */
  private traceFingerprint(): string {
    if (this.traceBuffer.length === 0) return '0';
    let folded = this.traceBuffer[0];
    for (let i = 1; i < this.traceBuffer.length; i++) {
      folded = folded.bind(this.traceBuffer[i]);
    }
    return folded.fingerprintHex();
  }
  
  /**
   * Evict least recently used traces
   */
  private evictCold(): void {
    const entries = [...this.traceCache.entries()]
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const toRemove = entries.slice(0, this.CACHE_MAX / 4);
    for (const [key] of toRemove) {
      this.traceCache.delete(key);
    }
  }
  
  // ─── Context Updates ──────────────────────────────────
  
  setData(data: unknown): void { this.context.pendingData = data; }
  setCursor(x: number, y: number, z: number): void { this.context.cursor = [x, y, z]; }
  setSelected(entity: string, target: string): void {
    this.context.selectedEntity = entity;
    this.context.selectedTarget = target;
  }
  
  // ─── Stats ────────────────────────────────────────────
  
  stats(): { traces: number; hotTraces: number; totalFrames: number } {
    let hot = 0;
    for (const trace of this.traceCache.values()) {
      if (trace.hitCount >= this.HOT_THRESHOLD) hot++;
    }
    return {
      traces: this.traceCache.size,
      hotTraces: hot,
      totalFrames: this.context.frameCount,
    };
  }
}
