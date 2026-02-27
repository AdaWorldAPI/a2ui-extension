/**
 * A2UI Engine — WebGPU Render Backend
 * 
 * The JIT compiles 64-bit frames into CompiledOps.
 * This engine executes those ops as GPU draw calls.
 * 
 * Two render modes:
 *   1. GRAPH: Neo4j data → force-directed / node-link (Chrome extension mode)
 *   2. VOXEL: same data → Minecraft-style voxel world (game engine mode)
 * 
 * The switch between modes is ONE BIT: BHV.RENDER_CUSTOM
 * When set, the engine reads the RenderHint from the Cypher envelope
 * and dispatches to the voxel pipeline instead of the graph pipeline.
 * 
 * Both pipelines consume the same CompiledOps from the JIT.
 */

import { CompiledOp } from '../jit/compiler';

// ═══════════════════════════════════════════════════════════════
// Engine Interface
// ═══════════════════════════════════════════════════════════════

export interface RenderBackend {
  init(canvas: HTMLCanvasElement): Promise<void>;
  execute(ops: CompiledOp[]): void;
  resize(w: number, h: number): void;
  destroy(): void;
}

// ═══════════════════════════════════════════════════════════════
// WebGPU Backend
// ═══════════════════════════════════════════════════════════════

export class WebGPUBackend implements RenderBackend {
  private device!: GPUDevice;
  private context!: GPUCanvasContext;
  private format!: GPUTextureFormat;
  private pipeline!: GPURenderPipeline;
  
  // Voxel state
  private chunks = new Map<string, VoxelChunk>();
  private camera = { x: 0, y: 64, z: 0, rx: 0, ry: 0 };
  private uniformBuffer!: GPUBuffer;
  
  async init(canvas: HTMLCanvasElement): Promise<void> {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU not available');
    
    this.device = await adapter.requestDevice();
    this.context = canvas.getContext('webgpu')!;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    
    this.context.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'premultiplied',
    });
    
    // Shared uniform buffer (camera matrix + time)
    this.uniformBuffer = this.device.createBuffer({
      size: 256, // mat4x4 + vec4 extras
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    
    await this.createPipeline();
  }
  
  private async createPipeline(): Promise<void> {
    const shaderModule = this.device.createShaderModule({
      code: VOXEL_SHADER,
    });
    
    this.pipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: shaderModule,
        entryPoint: 'vs_main',
        buffers: [{
          arrayStride: 32, // pos(3) + normal(3) + uv(2) = 8 floats
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },  // position
            { shaderLocation: 1, offset: 12, format: 'float32x3' }, // normal
            { shaderLocation: 2, offset: 24, format: 'float32x2' }, // uv
          ],
        }],
      },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.format }],
      },
      primitive: {
        topology: 'triangle-list',
        cullMode: 'back',
      },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less',
      },
    });
  }
  
  /**
   * Execute compiled operations from the JIT
   */
  execute(ops: CompiledOp[]): void {
    for (const op of ops) {
      switch (op.type) {
        case 'transform':
        case 'batch_transform':
          this.executeTransform(op);
          break;
        case 'spawn':
        case 'batch_spawn':
          this.executeSpawn(op);
          break;
        case 'destroy':
        case 'batch_destroy':
          this.executeDestroy(op);
          break;
        case 'render':
        case 'batch_render':
          this.executeRender(op);
          break;
        case 'state_change':
          this.executeStateChange(op);
          break;
        case 'gpu_call':
          this.executeGPUCall(op);
          break;
        case 'caster_blit':
          // Handled by caster module
          break;
        case 'noop':
          break;
      }
    }
    
    // Draw frame
    this.drawFrame();
  }
  
  private executeTransform(op: CompiledOp): void {
    if (op.type === 'transform') {
      if (op.target === 'camera') {
        this.camera.x += op.dx;
        this.camera.y += op.dy;
        this.camera.z += op.dz;
      }
    } else if (op.type === 'batch_transform') {
      for (const t of op.transforms) {
        if (t.target === 'camera') {
          this.camera.x += t.dx;
          this.camera.y += t.dy;
          this.camera.z += t.dz;
        }
      }
    }
  }
  
  private executeSpawn(op: CompiledOp): void {
    if (op.type === 'spawn') {
      this.setVoxel(...op.position, blockTypeFromEntity(op.entity));
    } else if (op.type === 'batch_spawn') {
      for (const e of op.entities) {
        this.setVoxel(...e.position, blockTypeFromEntity(e.entity));
      }
    }
  }
  
  private executeDestroy(op: CompiledOp): void {
    if (op.type === 'destroy' && op.target) {
      const [x, y, z] = op.target.split(',').map(Number);
      if (!isNaN(x)) this.setVoxel(x, y, z, 0); // air
    } else if (op.type === 'batch_destroy') {
      for (const t of op.targets) {
        const [x, y, z] = t.split(',').map(Number);
        if (!isNaN(x)) this.setVoxel(x, y, z, 0);
      }
    }
  }
  
  private executeRender(op: CompiledOp): void {
    // Trigger mesh rebuild for dirty chunks
    for (const chunk of this.chunks.values()) {
      if (chunk.dirty) {
        chunk.rebuildMesh(this.device);
      }
    }
  }
  
  private executeStateChange(op: CompiledOp): void {
    if (op.type !== 'state_change') return;
    switch (op.key) {
      case 'lod':
        // Adjust render distance
        break;
      case 'inspect':
        // Highlight voxel/node
        break;
    }
  }
  
  private executeGPUCall(op: CompiledOp): void {
    if (op.type !== 'gpu_call') return;
    // Direct GPU dispatch for custom shaders
    // Used by advanced render modes (raymarching, etc)
  }
  
  // ─── Voxel Operations ─────────────────────────────────
  
  private setVoxel(x: number, y: number, z: number, blockType: number): void {
    const cx = Math.floor(x / 16);
    const cz = Math.floor(z / 16);
    const key = `${cx},${cz}`;
    
    if (!this.chunks.has(key)) {
      this.chunks.set(key, new VoxelChunk(cx, cz));
    }
    
    const chunk = this.chunks.get(key)!;
    chunk.set(x - cx * 16, y, z - cz * 16, blockType);
  }
  
  // ─── Frame Draw ───────────────────────────────────────
  
  private drawFrame(): void {
    // Update camera uniform
    const viewMatrix = createViewMatrix(this.camera);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, viewMatrix);
    
    const encoder = this.device.createCommandEncoder();
    const textureView = this.context.getCurrentTexture().createView();
    
    // Create depth texture
    const depthTexture = this.device.createTexture({
      size: [this.context.canvas.width, this.context.canvas.height],
      format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: textureView,
        clearValue: { r: 0.05, g: 0.05, b: 0.08, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: depthTexture.createView(),
        depthClearValue: 1.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    
    pass.setPipeline(this.pipeline);
    
    // Draw each chunk
    for (const chunk of this.chunks.values()) {
      if (chunk.vertexBuffer && chunk.vertexCount > 0) {
        pass.setVertexBuffer(0, chunk.vertexBuffer);
        pass.draw(chunk.vertexCount);
      }
    }
    
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    depthTexture.destroy();
  }
  
  resize(w: number, h: number): void {
    // Canvas resize handled by CSS, but we may need to recreate depth
  }
  
  destroy(): void {
    this.device?.destroy();
  }
}

// ═══════════════════════════════════════════════════════════════
// Voxel Chunk (16×256×16)
// ═══════════════════════════════════════════════════════════════

class VoxelChunk {
  cx: number;
  cz: number;
  blocks: Uint8Array; // 16 * 256 * 16 = 65536
  dirty = false;
  vertexBuffer: GPUBuffer | null = null;
  vertexCount = 0;
  
  constructor(cx: number, cz: number) {
    this.cx = cx;
    this.cz = cz;
    this.blocks = new Uint8Array(16 * 256 * 16);
  }
  
  set(x: number, y: number, z: number, block: number): void {
    if (x < 0 || x > 15 || y < 0 || y > 255 || z < 0 || z > 15) return;
    this.blocks[y * 256 + z * 16 + x] = block;
    this.dirty = true;
  }
  
  get(x: number, y: number, z: number): number {
    if (x < 0 || x > 15 || y < 0 || y > 255 || z < 0 || z > 15) return 0;
    return this.blocks[y * 256 + z * 16 + x];
  }
  
  /**
   * Greedy meshing — builds optimized GPU vertex buffer
   * Only generates faces between solid and air blocks
   */
  rebuildMesh(device: GPUDevice): void {
    const vertices: number[] = [];
    
    // Simple per-face mesh (greedy meshing would be next optimization)
    for (let y = 0; y < 256; y++) {
      for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
          const block = this.get(x, y, z);
          if (block === 0) continue;
          
          const wx = this.cx * 16 + x;
          const wz = this.cz * 16 + z;
          
          // Check each face
          if (this.get(x, y + 1, z) === 0) addFace(vertices, wx, y, wz, 'top', block);
          if (this.get(x, y - 1, z) === 0) addFace(vertices, wx, y, wz, 'bottom', block);
          if (this.get(x + 1, y, z) === 0) addFace(vertices, wx, y, wz, 'right', block);
          if (this.get(x - 1, y, z) === 0) addFace(vertices, wx, y, wz, 'left', block);
          if (this.get(x, y, z + 1) === 0) addFace(vertices, wx, y, wz, 'front', block);
          if (this.get(x, y, z - 1) === 0) addFace(vertices, wx, y, wz, 'back', block);
        }
      }
    }
    
    if (vertices.length > 0) {
      const data = new Float32Array(vertices);
      this.vertexBuffer?.destroy();
      this.vertexBuffer = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
      new Float32Array(this.vertexBuffer.getMappedRange()).set(data);
      this.vertexBuffer.unmap();
      this.vertexCount = vertices.length / 8; // 8 floats per vertex
    }
    
    this.dirty = false;
  }
}

// ═══════════════════════════════════════════════════════════════
// Geometry Helpers
// ═══════════════════════════════════════════════════════════════

type Face = 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back';

function addFace(v: number[], x: number, y: number, z: number, face: Face, _block: number): void {
  // Each vertex: pos(3) + normal(3) + uv(2)
  const FACES: Record<Face, number[][]> = {
    top: [
      [x, y+1, z,   0,1,0, 0,0], [x+1, y+1, z,   0,1,0, 1,0],
      [x+1, y+1, z+1, 0,1,0, 1,1], [x, y+1, z,   0,1,0, 0,0],
      [x+1, y+1, z+1, 0,1,0, 1,1], [x, y+1, z+1, 0,1,0, 0,1],
    ],
    bottom: [
      [x, y, z+1,   0,-1,0, 0,0], [x+1, y, z+1,   0,-1,0, 1,0],
      [x+1, y, z,   0,-1,0, 1,1], [x, y, z+1,   0,-1,0, 0,0],
      [x+1, y, z,   0,-1,0, 1,1], [x, y, z,     0,-1,0, 0,1],
    ],
    right: [
      [x+1, y, z,   1,0,0, 0,0], [x+1, y, z+1,   1,0,0, 1,0],
      [x+1, y+1, z+1, 1,0,0, 1,1], [x+1, y, z,   1,0,0, 0,0],
      [x+1, y+1, z+1, 1,0,0, 1,1], [x+1, y+1, z, 1,0,0, 0,1],
    ],
    left: [
      [x, y, z+1,   -1,0,0, 0,0], [x, y, z,     -1,0,0, 1,0],
      [x, y+1, z,   -1,0,0, 1,1], [x, y, z+1,   -1,0,0, 0,0],
      [x, y+1, z,   -1,0,0, 1,1], [x, y+1, z+1, -1,0,0, 0,1],
    ],
    front: [
      [x, y, z+1,   0,0,1, 0,0], [x+1, y, z+1,   0,0,1, 1,0],
      [x+1, y+1, z+1, 0,0,1, 1,1], [x, y, z+1,   0,0,1, 0,0],
      [x+1, y+1, z+1, 0,0,1, 1,1], [x, y+1, z+1, 0,0,1, 0,1],
    ],
    back: [
      [x+1, y, z,   0,0,-1, 0,0], [x, y, z,     0,0,-1, 1,0],
      [x, y+1, z,   0,0,-1, 1,1], [x+1, y, z,   0,0,-1, 0,0],
      [x, y+1, z,   0,0,-1, 1,1], [x+1, y+1, z, 0,0,-1, 0,1],
    ],
  };
  
  for (const vertex of FACES[face]) {
    v.push(...vertex);
  }
}

function blockTypeFromEntity(entity: string): number {
  const types: Record<string, number> = {
    'block': 1, 'stone': 2, 'dirt': 3, 'grass': 4,
    'wood': 5, 'leaf': 6, 'water': 7, 'sand': 8,
    'node': 9, 'edge': 10, // Graph nodes rendered as voxels
  };
  return types[entity] || 1;
}

function createViewMatrix(cam: { x: number; y: number; z: number; rx: number; ry: number }): Float32Array {
  // Simplified view matrix — production would use full mat4
  const m = new Float32Array(64); // 256 bytes = mat4 + extras
  
  const cx = Math.cos(cam.rx), sx = Math.sin(cam.rx);
  const cy = Math.cos(cam.ry), sy = Math.sin(cam.ry);
  
  // Row-major view matrix
  m[0] = cy;      m[1] = 0;   m[2] = -sy;     m[3] = 0;
  m[4] = sx*sy;   m[5] = cx;  m[6] = sx*cy;   m[7] = 0;
  m[8] = cx*sy;   m[9] = -sx; m[10] = cx*cy;  m[11] = 0;
  m[12] = -cam.x; m[13] = -cam.y; m[14] = -cam.z; m[15] = 1;
  
  return m;
}

// ═══════════════════════════════════════════════════════════════
// WGSL Shader
// ═══════════════════════════════════════════════════════════════

const VOXEL_SHADER = /* wgsl */`
struct Uniforms {
  viewProj: mat4x4<f32>,
  time: f32,
  padding: vec3<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) normal: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) worldPos: vec3<f32>,
};

@vertex
fn vs_main(in: VertexInput) -> VertexOutput {
  var out: VertexOutput;
  out.position = u.viewProj * vec4<f32>(in.position, 1.0);
  out.normal = in.normal;
  out.uv = in.uv;
  out.worldPos = in.position;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  // Simple directional lighting
  let lightDir = normalize(vec3<f32>(0.3, 1.0, 0.5));
  let ambient = 0.3;
  let diffuse = max(dot(in.normal, lightDir), 0.0) * 0.7;
  let light = ambient + diffuse;
  
  // Grid-based coloring (each block face gets subtle variation)
  let blockX = floor(in.worldPos.x);
  let blockZ = floor(in.worldPos.z);
  let hash = fract(sin(blockX * 12.9898 + blockZ * 78.233) * 43758.5453);
  
  // Base color with variation
  let baseColor = vec3<f32>(0.4 + hash * 0.1, 0.6 + hash * 0.1, 0.3 + hash * 0.1);
  
  return vec4<f32>(baseColor * light, 1.0);
}
`;
