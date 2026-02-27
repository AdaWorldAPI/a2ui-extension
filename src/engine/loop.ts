/**
 * A2UI Game Loop
 * 
 * The convergence point: gRPC stream → JIT compiler → GPU engine
 * 
 * This is where a Chrome extension becomes a game engine.
 * The same 64-bit protocol that renders Neo4j graphs
 * now renders a voxel world at 60fps.
 * 
 * Architecture:
 * 
 *   gRPC-Web Stream
 *       │
 *       ▼
 *   ┌─────────────────┐
 *   │  Frame Ring      │  ← 64 frames deep
 *   │  Buffer          │  ← lockfree read
 *   └────────┬────────┘
 *            │
 *            ▼
 *   ┌─────────────────┐
 *   │  JIT Compiler    │  ← pattern match → compile → cache
 *   │  (hot traces)    │  ← CAM fingerprint = cache key
 *   └────────┬────────┘
 *            │ CompiledOp[]
 *            ▼
 *   ┌─────────────────┐
 *   │  Render Backend  │  ← WebGPU (voxel) or Canvas2D (graph)
 *   │  (batched calls) │  ← JIT batches: 3 moves → 1 GPU call
 *   └─────────────────┘
 *            │
 *            ▼
 *        60 FPS
 */

import { A2UIJIT, CompiledOp } from '../jit/compiler';
import { A2UITransport } from '../protocol/transport';
import { A2UIFrame, BTN, BHV } from '../protocol/frame';
import { WebGPUBackend, RenderBackend } from './webgpu';

// ═══════════════════════════════════════════════════════════════
// Game Loop
// ═══════════════════════════════════════════════════════════════

export interface GameConfig {
  canvas: HTMLCanvasElement;
  endpoint: string;
  mode: 'graph' | 'voxel' | 'hybrid';
  targetFps?: number;
  onStats?: (stats: FrameStats) => void;
}

export interface FrameStats {
  fps: number;
  frameTime: number;
  jitTraces: number;
  jitHotTraces: number;
  pendingOps: number;
  gpuTime: number;
}

export class A2UIGameLoop {
  private jit: A2UIJIT;
  private transport: A2UITransport;
  private backend: RenderBackend;
  private config: Required<GameConfig>;
  
  // Frame timing
  private running = false;
  private lastFrameTime = 0;
  private frameInterval: number;
  private frameTimes: number[] = [];
  
  // Operation queue (frames arrive async, consumed by render loop)
  private opQueue: CompiledOp[] = [];
  private inputQueue: A2UIFrame[] = [];
  
  // Input state
  private keysDown = new Set<string>();
  private mousePos = { x: 0, y: 0 };
  private mouseButtons = { left: false, right: false, middle: false };
  
  constructor(config: GameConfig) {
    this.config = {
      targetFps: 60,
      onStats: () => {},
      ...config,
    };
    
    this.frameInterval = 1000 / this.config.targetFps;
    this.jit = new A2UIJIT();
    this.backend = new WebGPUBackend();
    
    // Transport feeds frames into the JIT
    this.transport = new A2UITransport({
      endpoint: config.endpoint,
      onFrame: (frame) => {
        const ops = this.jit.execute(frame);
        this.opQueue.push(...ops);
      },
      onCypher: (envelope) => {
        this.jit.setData(envelope);
        // Trigger render
        const renderFrame = new A2UIFrame();
        renderFrame.btn(BTN.EXEC).bhv(BHV.RENDER_GRAPH).bhv(BHV.DATA_READY);
        const ops = this.jit.execute(renderFrame);
        this.opQueue.push(...ops);
      },
    });
  }
  
  async start(): Promise<void> {
    await this.backend.init(this.config.canvas);
    await this.transport.connect();
    this.setupInput();
    this.running = true;
    this.lastFrameTime = performance.now();
    requestAnimationFrame((t) => this.tick(t));
  }
  
  stop(): void {
    this.running = false;
    this.transport.disconnect();
    this.backend.destroy();
  }
  
  // ─── Main Tick ────────────────────────────────────────
  
  private tick(now: number): void {
    if (!this.running) return;
    
    const delta = now - this.lastFrameTime;
    
    if (delta >= this.frameInterval) {
      this.lastFrameTime = now - (delta % this.frameInterval);
      
      // 1. Process local input → frames → JIT
      this.processInput();
      
      // 2. Drain op queue → GPU
      if (this.opQueue.length > 0) {
        this.backend.execute(this.opQueue);
        this.opQueue = [];
      }
      
      // 3. Stats
      this.frameTimes.push(delta);
      if (this.frameTimes.length > 60) this.frameTimes.shift();
      
      const avgFrame = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
      const jitStats = this.jit.stats();
      
      this.config.onStats({
        fps: Math.round(1000 / avgFrame),
        frameTime: Math.round(avgFrame * 100) / 100,
        jitTraces: jitStats.traces,
        jitHotTraces: jitStats.hotTraces,
        pendingOps: this.opQueue.length,
        gpuTime: 0, // TODO: GPU timestamp queries
      });
    }
    
    requestAnimationFrame((t) => this.tick(t));
  }
  
  // ─── Input Processing ─────────────────────────────────
  
  private processInput(): void {
    const frame = new A2UIFrame();
    let hasInput = false;
    
    // Keyboard → button bits
    if (this.keysDown.has('w') || this.keysDown.has('ArrowUp')) {
      frame.btn(BTN.NAV_UP); hasInput = true;
    }
    if (this.keysDown.has('s') || this.keysDown.has('ArrowDown')) {
      frame.btn(BTN.NAV_DOWN); hasInput = true;
    }
    if (this.keysDown.has('a') || this.keysDown.has('ArrowLeft')) {
      frame.btn(BTN.NAV_LEFT); hasInput = true;
    }
    if (this.keysDown.has('d') || this.keysDown.has('ArrowRight')) {
      frame.btn(BTN.NAV_RIGHT); hasInput = true;
    }
    if (this.keysDown.has(' ')) {
      frame.btn(BTN.EXEC); hasInput = true;
    }
    if (this.keysDown.has('e')) {
      frame.btn(BTN.SELECT); frame.bhv(BHV.HIGHLIGHT); frame.bhv(BHV.EXPAND);
      hasInput = true;
    }
    if (this.keysDown.has('q')) {
      frame.btn(BTN.CONTEXT); hasInput = true;
    }
    if (this.keysDown.has('f')) {
      frame.btn(BTN.FULLSCREEN); hasInput = true;
    }
    if (this.keysDown.has('Tab')) {
      frame.btn(BTN.LAYOUT); frame.bhv(BHV.LAYOUT_SHIFT);
      hasInput = true;
    }
    if (this.keysDown.has('Escape')) {
      frame.btn(BTN.CANCEL); hasInput = true;
    }
    if (this.keysDown.has('z')) {
      frame.btn(BTN.UNDO); hasInput = true;
    }
    if (this.keysDown.has('y')) {
      frame.btn(BTN.REDO); hasInput = true;
    }
    if (this.keysDown.has('/')) {
      frame.btn(BTN.SEARCH); frame.bhv(BHV.SIDEBAR); hasInput = true;
    }
    
    // Mouse buttons
    if (this.mouseButtons.left) {
      frame.btn(BTN.CREATE); frame.bhv(BHV.ANIMATE); hasInput = true;
    }
    if (this.mouseButtons.right) {
      frame.btn(BTN.DELETE); frame.bhv(BHV.ANIMATE); hasInput = true;
    }
    
    // Add behavior hints for animation
    if (hasInput) {
      frame.bhv(BHV.ANIMATE);
    }
    
    if (hasInput) {
      // Local JIT execution
      const ops = this.jit.execute(frame);
      this.opQueue.push(...ops);
      
      // Send upstream (server sees all input)
      this.transport.send(frame);
    }
  }
  
  private setupInput(): void {
    const canvas = this.config.canvas;
    canvas.tabIndex = 0;
    canvas.focus();
    
    canvas.addEventListener('keydown', (e) => {
      e.preventDefault();
      this.keysDown.add(e.key);
    });
    
    canvas.addEventListener('keyup', (e) => {
      this.keysDown.delete(e.key);
    });
    
    canvas.addEventListener('mousedown', (e) => {
      if (e.button === 0) this.mouseButtons.left = true;
      if (e.button === 2) this.mouseButtons.right = true;
      if (e.button === 1) this.mouseButtons.middle = true;
    });
    
    canvas.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouseButtons.left = false;
      if (e.button === 2) this.mouseButtons.right = false;
      if (e.button === 1) this.mouseButtons.middle = false;
    });
    
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      this.mousePos.x = e.clientX - rect.left;
      this.mousePos.y = e.clientY - rect.top;
      this.jit.setCursor(
        Math.floor(this.mousePos.x / 16),
        0,
        Math.floor(this.mousePos.y / 16)
      );
    });
    
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const frame = new A2UIFrame();
      if (e.deltaY < 0) {
        frame.btn(BTN.ZOOM_IN).bhv(BHV.ANIMATE);
      } else {
        frame.btn(BTN.ZOOM_OUT).bhv(BHV.ANIMATE);
      }
      const ops = this.jit.execute(frame);
      this.opQueue.push(...ops);
    });
    
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  
  // ─── API ──────────────────────────────────────────────
  
  /** Send a Cypher query (renders result as voxels or graph) */
  cypher(query: string, hint?: string): void {
    this.transport.cypher(query, undefined, hint);
  }
  
  /** Direct frame injection (for scripting) */
  inject(frame: A2UIFrame): void {
    const ops = this.jit.execute(frame);
    this.opQueue.push(...ops);
  }
  
  /** Get JIT stats */
  getStats() { return this.jit.stats(); }
}

// ═══════════════════════════════════════════════════════════════
// Quick Start
// ═══════════════════════════════════════════════════════════════

/**
 * One-liner to boot the engine:
 * 
 *   import { boot } from './engine/loop';
 *   const game = await boot(document.getElementById('canvas'), 'https://a2ui.railway.app');
 *   game.cypher('MATCH (n:N_People)-[r]->(m) RETURN n, r, m LIMIT 100');
 */
export async function boot(
  canvas: HTMLCanvasElement | string,
  endpoint: string,
  mode: 'graph' | 'voxel' | 'hybrid' = 'hybrid'
): Promise<A2UIGameLoop> {
  const el = typeof canvas === 'string' 
    ? document.getElementById(canvas) as HTMLCanvasElement
    : canvas;
  
  if (!el) throw new Error('Canvas not found');
  
  const game = new A2UIGameLoop({ canvas: el, endpoint, mode });
  await game.start();
  return game;
}
