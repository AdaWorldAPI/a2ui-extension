/**
 * A2UI Voxel Bridge
 * 
 * Maps Neo4j graph topology into 3D voxel space.
 * Nodes become structures, edges become paths,
 * properties become block types and colors.
 * 
 * This is where "graph visualization" becomes "walking through your data."
 * 
 * The aiwar dataset example:
 *   N_People (Epstein, etc.)  → towers at positions from force layout
 *   N_Systems                 → underground bunkers (hidden infrastructure)
 *   N_Civic                   → civic buildings (courts, agencies)
 *   N_Stakeholders            → corporate towers
 *   Edges                     → bridges/tunnels between structures
 *   opacity 0-5               → bridge visibility (glass to solid)
 *   phase ENABLING→LOCKED→WEAPONIZED → color gradient (green→yellow→red)
 *   exposure_level             → tower height
 */

import type { CypherEnvelope, CypherNode, CypherEdge } from '../protocol/transport';

// ═══════════════════════════════════════════════════════════════
// Graph → Voxel Mapping
// ═══════════════════════════════════════════════════════════════

export interface VoxelWorld {
  blocks: Array<{
    x: number; y: number; z: number;
    type: number;
    color: [number, number, number];
    meta?: Record<string, string>;
  }>;
  spawn: [number, number, number]; // player start position
}

/**
 * Convert a CypherEnvelope into placeable voxel blocks
 */
export function graphToVoxels(envelope: CypherEnvelope): VoxelWorld {
  const world: VoxelWorld = { blocks: [], spawn: [0, 65, 0] };
  
  // 1. Force layout to get 2D positions
  const positions = forceLayout(envelope.nodes, envelope.edges);
  
  // 2. Generate structures for each node
  for (const node of envelope.nodes) {
    const pos = positions.get(node.id);
    if (!pos) continue;
    
    const structure = nodeToStructure(node, pos);
    world.blocks.push(...structure);
  }
  
  // 3. Generate paths for edges
  for (const edge of envelope.edges) {
    const startPos = positions.get(edge.startNode);
    const endPos = positions.get(edge.endNode);
    if (!startPos || !endPos) continue;
    
    const path = edgeToPath(edge, startPos, endPos);
    world.blocks.push(...path);
  }
  
  // 4. Ground plane
  const allX = [...positions.values()].map(p => p.x);
  const allZ = [...positions.values()].map(p => p.z);
  const minX = Math.min(...allX) - 10;
  const maxX = Math.max(...allX) + 10;
  const minZ = Math.min(...allZ) - 10;
  const maxZ = Math.max(...allZ) + 10;
  
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      world.blocks.push({
        x, y: 0, z,
        type: BlockTypes.GROUND,
        color: [40, 40, 45],
      });
    }
  }
  
  // Spawn at center
  const cx = Math.round((minX + maxX) / 2);
  const cz = Math.round((minZ + maxZ) / 2);
  world.spawn = [cx, 20, cz];
  
  return world;
}

// ═══════════════════════════════════════════════════════════════
// Node → Structure
// ═══════════════════════════════════════════════════════════════

interface Position3D { x: number; y: number; z: number; }

const BlockTypes = {
  GROUND: 1,
  STONE: 2,
  GLASS: 3,
  WOOD: 4,
  LEAF: 5,
  WATER: 6,
  RED: 7,
  GREEN: 8,
  BLUE: 9,
  GOLD: 10,
  // Special
  NODE_CORE: 11,
  EDGE_PATH: 12,
  HIGHLIGHT: 13,
} as const;

const LABEL_STYLES: Record<string, {
  type: number;
  color: [number, number, number];
  shape: 'tower' | 'bunker' | 'dome' | 'pyramid' | 'tree';
  baseSize: number;
}> = {
  'N_People': { type: BlockTypes.RED, color: [255, 107, 107], shape: 'tower', baseSize: 3 },
  'N_Systems': { type: BlockTypes.STONE, color: [78, 205, 196], shape: 'bunker', baseSize: 4 },
  'N_Civic': { type: BlockTypes.BLUE, color: [69, 183, 209], shape: 'dome', baseSize: 3 },
  'N_Stakeholders': { type: BlockTypes.GOLD, color: [150, 206, 180], shape: 'pyramid', baseSize: 4 },
  'N_Historical': { type: BlockTypes.WOOD, color: [221, 160, 221], shape: 'tree', baseSize: 2 },
};

function nodeToStructure(node: CypherNode, pos: Position3D): VoxelWorld['blocks'] {
  const blocks: VoxelWorld['blocks'] = [];
  const label = node.labels[0] || 'default';
  const style = LABEL_STYLES[label] || { type: BlockTypes.STONE, color: [128, 128, 128], shape: 'tower' as const, baseSize: 2 };
  
  // Height from exposure level (1-10 → 3-30 blocks tall)
  const height = Math.max(3, Math.round((node.exposureLevel || 3) * 3));
  const size = style.baseSize;
  
  switch (style.shape) {
    case 'tower':
      // Rectangular tower
      for (let y = 1; y <= height; y++) {
        for (let dx = -size; dx <= size; dx++) {
          for (let dz = -size; dz <= size; dz++) {
            // Hollow interior
            const isWall = Math.abs(dx) === size || Math.abs(dz) === size || y === 1 || y === height;
            if (isWall) {
              blocks.push({
                x: pos.x + dx, y, z: pos.z + dz,
                type: style.type,
                color: style.color,
                meta: { nodeId: String(node.id), name: node.properties['name'] || '' },
              });
            }
          }
        }
      }
      // Core block (glowing)
      blocks.push({
        x: pos.x, y: Math.round(height / 2), z: pos.z,
        type: BlockTypes.NODE_CORE,
        color: [255, 255, 255],
        meta: { nodeId: String(node.id) },
      });
      break;
      
    case 'bunker':
      // Underground structure (below y=0)
      for (let y = -height; y <= 0; y++) {
        for (let dx = -size; dx <= size; dx++) {
          for (let dz = -size; dz <= size; dz++) {
            const isWall = Math.abs(dx) === size || Math.abs(dz) === size || y === -height || y === 0;
            if (isWall) {
              blocks.push({
                x: pos.x + dx, y, z: pos.z + dz,
                type: style.type,
                color: style.color,
              });
            }
          }
        }
      }
      // Surface hatch
      blocks.push({
        x: pos.x, y: 1, z: pos.z,
        type: BlockTypes.GLASS,
        color: [200, 200, 255],
      });
      break;
      
    case 'dome':
      // Half-sphere
      for (let dy = 0; dy <= size * 2; dy++) {
        const radius = Math.sqrt(Math.max(0, (size * 2) ** 2 - (dy - size * 2) ** 2));
        const r = Math.round(radius);
        for (let dx = -r; dx <= r; dx++) {
          for (let dz = -r; dz <= r; dz++) {
            if (dx * dx + dz * dz <= r * r && dx * dx + dz * dz >= (r - 1) * (r - 1)) {
              blocks.push({
                x: pos.x + dx, y: dy + 1, z: pos.z + dz,
                type: style.type,
                color: style.color,
              });
            }
          }
        }
      }
      break;
      
    case 'pyramid':
      for (let y = 1; y <= height; y++) {
        const layerSize = size - Math.floor((y - 1) * size / height);
        for (let dx = -layerSize; dx <= layerSize; dx++) {
          for (let dz = -layerSize; dz <= layerSize; dz++) {
            blocks.push({
              x: pos.x + dx, y, z: pos.z + dz,
              type: style.type,
              color: style.color,
            });
          }
        }
      }
      break;
      
    case 'tree':
      // Trunk
      for (let y = 1; y <= height; y++) {
        blocks.push({ x: pos.x, y, z: pos.z, type: BlockTypes.WOOD, color: [139, 90, 43] });
      }
      // Canopy
      const canopyR = size + 1;
      for (let dy = -canopyR; dy <= canopyR; dy++) {
        for (let dx = -canopyR; dx <= canopyR; dx++) {
          for (let dz = -canopyR; dz <= canopyR; dz++) {
            if (dx * dx + dy * dy + dz * dz <= canopyR * canopyR) {
              blocks.push({
                x: pos.x + dx, y: height + dy, z: pos.z + dz,
                type: BlockTypes.LEAF,
                color: style.color,
              });
            }
          }
        }
      }
      break;
  }
  
  return blocks;
}

// ═══════════════════════════════════════════════════════════════
// Edge → Path
// ═══════════════════════════════════════════════════════════════

function edgeToPath(edge: CypherEdge, start: Position3D, end: Position3D): VoxelWorld['blocks'] {
  const blocks: VoxelWorld['blocks'] = [];
  
  // Phase → color
  const phaseColors: Record<string, [number, number, number]> = {
    'ENABLING': [78, 205, 196],
    'LOCKED': [255, 200, 50],
    'WEAPONIZED': [255, 50, 50],
  };
  const color = phaseColors[edge.phase || ''] || [100, 100, 100];
  
  // Opacity → block type (0=invisible, 1-2=glass, 3-4=stone, 5=solid)
  const opacity = edge.opacity ?? 3;
  let type = BlockTypes.EDGE_PATH;
  if (opacity <= 2) type = BlockTypes.GLASS;
  if (opacity >= 4) type = BlockTypes.STONE;
  
  // Bresenham 3D line
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const steps = Math.max(Math.abs(dx), Math.abs(dz), 1);
  
  // Bridge height: y=2 for most, y=underground for hidden edges
  const bridgeY = opacity <= 1 ? -2 : 2;
  
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(start.x + dx * t);
    const z = Math.round(start.z + dz * t);
    
    blocks.push({
      x, y: bridgeY, z,
      type,
      color,
      meta: {
        edgeType: edge.type,
        phase: edge.phase || '',
        motive: edge.motive || '',
      },
    });
    
    // Railings for visible bridges
    if (opacity >= 3) {
      blocks.push({ x, y: bridgeY + 1, z: z - 1, type: BlockTypes.GLASS, color: [80, 80, 80] });
      blocks.push({ x, y: bridgeY + 1, z: z + 1, type: BlockTypes.GLASS, color: [80, 80, 80] });
    }
  }
  
  return blocks;
}

// ═══════════════════════════════════════════════════════════════
// Simple Force Layout (2D → 3D positions)
// ═══════════════════════════════════════════════════════════════

function forceLayout(
  nodes: CypherNode[],
  edges: CypherEdge[],
  iterations = 50,
  scale = 5
): Map<number, Position3D> {
  const positions = new Map<number, { x: number; z: number; vx: number; vz: number }>();
  
  // Initialize with circular layout
  nodes.forEach((n, i) => {
    const angle = (i / nodes.length) * Math.PI * 2;
    const r = Math.sqrt(nodes.length) * scale;
    positions.set(n.id, {
      x: Math.round(Math.cos(angle) * r),
      z: Math.round(Math.sin(angle) * r),
      vx: 0, vz: 0,
    });
  });
  
  // Iterate
  for (let iter = 0; iter < iterations; iter++) {
    const cooling = 1 - iter / iterations;
    
    // Repulsion
    for (const a of nodes) {
      for (const b of nodes) {
        if (a.id >= b.id) continue;
        const pa = positions.get(a.id)!;
        const pb = positions.get(b.id)!;
        const dx = pb.x - pa.x;
        const dz = pb.z - pa.z;
        const d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
        const force = (scale * scale * 50) / (d * d) * cooling;
        const fx = (dx / d) * force;
        const fz = (dz / d) * force;
        pa.vx -= fx; pa.vz -= fz;
        pb.vx += fx; pb.vz += fz;
      }
    }
    
    // Attraction (edges)
    for (const e of edges) {
      const pa = positions.get(e.startNode);
      const pb = positions.get(e.endNode);
      if (!pa || !pb) continue;
      const dx = pb.x - pa.x;
      const dz = pb.z - pa.z;
      const d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      const force = (d / scale) * 0.1 * cooling;
      const fx = (dx / d) * force;
      const fz = (dz / d) * force;
      pa.vx += fx; pa.vz += fz;
      pb.vx -= fx; pb.vz -= fz;
    }
    
    // Apply
    for (const pos of positions.values()) {
      pos.x += Math.round(pos.vx);
      pos.z += Math.round(pos.vz);
      pos.vx *= 0.8;
      pos.vz *= 0.8;
    }
  }
  
  // Convert to 3D (y=0 for ground-level structures)
  const result = new Map<number, Position3D>();
  for (const [id, pos] of positions) {
    result.set(id, { x: pos.x, y: 0, z: pos.z });
  }
  return result;
}
