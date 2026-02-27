/**
 * A2UI gRPC-Web Transport
 * 
 * Connects the Chrome extension to Rust backend via gRPC-Web.
 * Uses @connectrpc/connect-web compatible framing over fetch().
 * 
 * Why not native gRPC? Chrome extensions can't do HTTP/2 trailers.
 * gRPC-Web works over standard fetch with base64 or binary framing.
 */

import { A2UIFrame, FrameCodec, BHV } from './frame';

export interface A2UIConfig {
  endpoint: string;         // e.g. "https://a2ui-production.up.railway.app"
  sessionId?: string;
  maxReconnects?: number;
  heartbeatMs?: number;
  onFrame?: (frame: A2UIFrame) => void;
  onCypher?: (envelope: CypherEnvelope) => void;
  onCaster?: (frame: CasterData) => void;
  onError?: (err: Error) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
}

export interface CypherEnvelope {
  nodes: CypherNode[];
  edges: CypherEdge[];
  rows?: Record<string, unknown>[];
  hint: string;
  meta: Record<string, string>;
  camFingerprint: bigint;
}

export interface CypherNode {
  id: number;
  labels: string[];
  properties: Record<string, string>;
  receptor?: string;
  mcclellandStage?: string;
  rubiconPhase?: string;
  qualiaMask?: string;
  exposureLevel?: number;
  nodeFunction?: string;
}

export interface CypherEdge {
  id: number;
  type: string;
  startNode: number;
  endNode: number;
  properties: Record<string, string>;
  edgeFunction?: string;
  leverageDirection?: string;
  flowType?: string;
  opacity?: number;
  phase?: string;
  motive?: string;
}

export interface CasterData {
  mode: 'keyframe' | 'delta' | 'cursor';
  width: number;
  height: number;
  pixels?: ArrayBuffer;
  rects?: Array<{ x: number; y: number; w: number; h: number; data: ArrayBuffer }>;
}

// ═══════════════════════════════════════════════════════════════
// Transport Layer
// ═══════════════════════════════════════════════════════════════

export class A2UITransport {
  private config: Required<A2UIConfig>;
  private abortCtrl: AbortController | null = null;
  private seq = 0n;
  private reconnects = 0;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private connected = false;
  
  constructor(config: A2UIConfig) {
    this.config = {
      maxReconnects: 5,
      heartbeatMs: 5000,
      sessionId: crypto.randomUUID(),
      onFrame: () => {},
      onCypher: () => {},
      onCaster: () => {},
      onError: () => {},
      onConnect: () => {},
      onDisconnect: () => {},
      ...config,
    };
  }
  
  /** Open bidirectional stream */
  async connect(): Promise<void> {
    this.abortCtrl = new AbortController();
    
    try {
      // gRPC-Web bidirectional via server-sent events + POST
      // Upstream: POST frames as binary
      // Downstream: SSE stream of frames
      await this.startDownstream();
      this.connected = true;
      this.reconnects = 0;
      this.config.onConnect();
      this.startHeartbeat();
    } catch (err) {
      this.handleError(err as Error);
    }
  }
  
  /** Send a 64-bit frame upstream */
  async send(frame: A2UIFrame): Promise<void> {
    const seq = this.seq++;
    const ts = BigInt(Date.now()) * 1000n; // microseconds
    const packed = FrameCodec.encode([{ seq, ts, frame }]);
    
    try {
      await fetch(`${this.config.endpoint}/a2ui.A2UI/Stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/grpc-web+proto',
          'X-Session-Id': this.config.sessionId,
          'X-Grpc-Web': '1',
        },
        body: new Uint8Array(packed),
        signal: this.abortCtrl?.signal,
      });
    } catch (err) {
      this.handleError(err as Error);
    }
  }
  
  /** Send a Cypher query */
  async cypher(query: string, params?: Record<string, string>, hint?: string): Promise<void> {
    try {
      const response = await fetch(`${this.config.endpoint}/a2ui.A2UI/CypherQuery`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': this.config.sessionId,
        },
        body: JSON.stringify({ cypher: query, params, hint }),
        signal: this.abortCtrl?.signal,
      });
      
      // Stream responses
      const reader = response.body?.getReader();
      if (!reader) return;
      
      const decoder = new TextDecoder();
      let buffer = '';
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              const envelope = JSON.parse(line.slice(6)) as CypherEnvelope;
              this.config.onCypher(envelope);
            } catch { /* skip malformed */ }
          }
        }
      }
    } catch (err) {
      this.handleError(err as Error);
    }
  }
  
  /** Disconnect */
  disconnect(): void {
    this.abortCtrl?.abort();
    this.connected = false;
    this.config.onDisconnect();
  }
  
  /** Is connected? */
  isConnected(): boolean { return this.connected; }
  
  // ─── Internal ─────────────────────────────────────────────
  
  private async startDownstream(): Promise<void> {
    const response = await fetch(`${this.config.endpoint}/a2ui.A2UI/Stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/grpc-web+proto',
        'X-Session-Id': this.config.sessionId,
        'X-Grpc-Web': '1',
        'X-Stream-Type': 'downstream',
      },
      signal: this.abortCtrl?.signal,
    });
    
    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body');
    
    this.processDownstream(reader);
  }
  
  private async processDownstream(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        // Each chunk is 24 bytes: [seq:8][ts:8][frame:8]
        if (value.byteLength >= 24) {
          const frames = FrameCodec.decode(value.buffer);
          for (const { frame } of frames) {
            // Route by behavior bits
            if (frame.has(BHV.CASTER_FRAME)) {
              // Caster data follows in next chunk
              this.config.onFrame(frame);
            } else if (frame.has(BHV.DATA_READY)) {
              // Cypher envelope follows
              this.config.onFrame(frame);
            } else {
              this.config.onFrame(frame);
            }
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        this.handleError(err as Error);
      }
    }
  }
  
  private startHeartbeat(): void {
    const interval = setInterval(() => {
      if (!this.connected) {
        clearInterval(interval);
        return;
      }
      const hb = new A2UIFrame();
      hb.bhv(BHV.HEARTBEAT);
      this.send(hb);
    }, this.config.heartbeatMs);
  }
  
  private handleError(err: Error): void {
    this.config.onError(err);
    if (this.reconnects < this.config.maxReconnects) {
      this.reconnects++;
      const delay = Math.min(1000 * 2 ** this.reconnects, 30000);
      setTimeout(() => this.connect(), delay);
    } else {
      this.disconnect();
    }
  }
}
