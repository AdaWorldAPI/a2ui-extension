/**
 * A2UI Cypher Renderer
 * 
 * The "Quarto replacement" — renders CypherEnvelope payloads
 * into live DOM elements based on RenderHint.
 * 
 * This is the thin client's only job: receive graph data,
 * render it. No business logic, no query building.
 * The Rust backend decides what to show; we just show it.
 */

import type { CypherEnvelope, CypherNode, CypherEdge } from '../protocol/transport';

// ═══════════════════════════════════════════════════════════════
// Render Strategies
// ═══════════════════════════════════════════════════════════════

type RenderStrategy = (envelope: CypherEnvelope, container: HTMLElement) => void;

const strategies: Record<string, RenderStrategy> = {
  graph: renderForceGraph,
  table: renderTable,
  tree: renderTree,
  timeline: renderTimeline,
  force: renderForceGraph,
  radial: renderRadialTree,
  sankey: renderSankey,
  heatmap: renderHeatmap,
  auto: autoRender,
};

/**
 * Main entry: render a CypherEnvelope into a container
 */
export function renderCypher(envelope: CypherEnvelope, container: HTMLElement): void {
  const strategy = strategies[envelope.hint] || strategies.auto;
  
  // Clear previous
  container.innerHTML = '';
  container.dataset.camFingerprint = envelope.camFingerprint.toString(16);
  
  // Apply meta as CSS custom properties
  for (const [key, value] of Object.entries(envelope.meta)) {
    container.style.setProperty(`--a2ui-${key}`, value);
  }
  
  strategy(envelope, container);
}

// ─── Auto-detect best render mode ────────────────────────────

function autoRender(env: CypherEnvelope, container: HTMLElement): void {
  if (env.nodes.length > 0 && env.edges.length > 0) {
    renderForceGraph(env, container);
  } else if (env.rows && env.rows.length > 0) {
    renderTable(env, container);
  } else if (env.nodes.length > 0) {
    renderTree(env, container);
  } else {
    renderTable(env, container);
  }
}

// ─── Force-Directed Graph (D3-style with vanilla JS) ─────────

function renderForceGraph(env: CypherEnvelope, container: HTMLElement): void {
  const canvas = document.createElement('canvas');
  const width = container.clientWidth || 800;
  const height = container.clientHeight || 600;
  canvas.width = width;
  canvas.height = height;
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  container.appendChild(canvas);
  
  const ctx = canvas.getContext('2d')!;
  
  // Simple force simulation
  const nodes = env.nodes.map((n, i) => ({
    ...n,
    x: width / 2 + (Math.random() - 0.5) * 200,
    y: height / 2 + (Math.random() - 0.5) * 200,
    vx: 0, vy: 0,
  }));
  
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  
  const edges = env.edges.filter(e => 
    nodeMap.has(e.startNode) && nodeMap.has(e.endNode)
  );
  
  // Color by label/phase
  function nodeColor(n: CypherNode): string {
    if (n.qualiaMask) return n.qualiaMask;
    const label = n.labels[0] || '';
    const colors: Record<string, string> = {
      'N_People': '#ff6b6b',
      'N_Systems': '#4ecdc4',
      'N_Civic': '#45b7d1',
      'N_Stakeholders': '#96ceb4',
      'N_Historical': '#dda0dd',
    };
    return colors[label] || '#888';
  }
  
  function edgeColor(e: CypherEdge): string {
    const phases: Record<string, string> = {
      'ENABLING': '#4ecdc4',
      'LOCKED': '#ff6b6b',
      'WEAPONIZED': '#ff0000',
    };
    return phases[e.phase || ''] || `rgba(255,255,255,${(e.opacity ?? 3) / 5})`;
  }
  
  // Force simulation loop
  let running = true;
  
  function tick() {
    if (!running) return;
    
    // Repulsion
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[j].x - nodes[i].x;
        const dy = nodes[j].y - nodes[i].y;
        const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        const force = 500 / (d * d);
        const fx = (dx / d) * force;
        const fy = (dy / d) * force;
        nodes[i].vx -= fx; nodes[i].vy -= fy;
        nodes[j].vx += fx; nodes[j].vy += fy;
      }
    }
    
    // Attraction (edges)
    for (const e of edges) {
      const source = nodeMap.get(e.startNode)!;
      const target = nodeMap.get(e.endNode)!;
      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const force = (d - 100) * 0.01;
      const fx = (dx / d) * force;
      const fy = (dy / d) * force;
      (source as any).vx += fx; (source as any).vy += fy;
      (target as any).vx -= fx; (target as any).vy -= fy;
    }
    
    // Center gravity
    for (const n of nodes) {
      n.vx += (width / 2 - n.x) * 0.001;
      n.vy += (height / 2 - n.y) * 0.001;
    }
    
    // Apply velocity with damping
    for (const n of nodes) {
      n.vx *= 0.9; n.vy *= 0.9;
      n.x += n.vx; n.y += n.vy;
      n.x = Math.max(20, Math.min(width - 20, n.x));
      n.y = Math.max(20, Math.min(height - 20, n.y));
    }
    
    // Draw
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, width, height);
    
    // Edges
    for (const e of edges) {
      const source = nodeMap.get(e.startNode)!;
      const target = nodeMap.get(e.endNode)!;
      ctx.beginPath();
      ctx.moveTo((source as any).x, (source as any).y);
      ctx.lineTo((target as any).x, (target as any).y);
      ctx.strokeStyle = edgeColor(e);
      ctx.lineWidth = Math.max(0.5, (e.opacity ?? 3) / 2);
      ctx.stroke();
      
      // Edge label
      if (e.type) {
        const mx = ((source as any).x + (target as any).x) / 2;
        const my = ((source as any).y + (target as any).y) / 2;
        ctx.fillStyle = '#666';
        ctx.font = '9px monospace';
        ctx.fillText(e.type, mx, my);
      }
    }
    
    // Nodes
    for (const n of nodes) {
      const r = n.exposureLevel ? 4 + n.exposureLevel * 2 : 6;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = nodeColor(n);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 0.5;
      ctx.stroke();
      
      // Label
      const name = n.properties['name'] || n.labels[0] || `#${n.id}`;
      ctx.fillStyle = '#ccc';
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(name, n.x, n.y + r + 12);
      
      // Node function badge
      if (n.nodeFunction) {
        ctx.fillStyle = '#555';
        ctx.font = '8px monospace';
        ctx.fillText(n.nodeFunction, n.x, n.y + r + 22);
      }
    }
    
    requestAnimationFrame(tick);
  }
  
  tick();
  
  // Cleanup on container removal
  const observer = new MutationObserver(() => {
    if (!container.contains(canvas)) {
      running = false;
      observer.disconnect();
    }
  });
  observer.observe(container.parentElement || document.body, { childList: true, subtree: true });
}

// ─── Table Renderer ──────────────────────────────────────────

function renderTable(env: CypherEnvelope, container: HTMLElement): void {
  const table = document.createElement('table');
  table.className = 'a2ui-table';
  table.style.cssText = 'width:100%;border-collapse:collapse;font:12px monospace;color:#ccc;';
  
  // Determine columns from nodes or rows
  if (env.rows && env.rows.length > 0) {
    const cols = Object.keys(env.rows[0]);
    
    // Header
    const thead = table.createTHead();
    const hr = thead.insertRow();
    cols.forEach(c => {
      const th = document.createElement('th');
      th.textContent = c;
      th.style.cssText = 'padding:8px;border-bottom:2px solid #333;text-align:left;color:#888;';
      hr.appendChild(th);
    });
    
    // Body
    const tbody = table.createTBody();
    for (const row of env.rows) {
      const tr = tbody.insertRow();
      cols.forEach(c => {
        const td = tr.insertCell();
        const val = (row as any)[c];
        td.textContent = typeof val === 'object' ? JSON.stringify(val) : String(val ?? '');
        td.style.cssText = 'padding:6px 8px;border-bottom:1px solid #222;';
      });
    }
  } else if (env.nodes.length > 0) {
    // Render nodes as table
    const allProps = new Set<string>();
    env.nodes.forEach(n => Object.keys(n.properties).forEach(k => allProps.add(k)));
    const cols = ['id', 'labels', ...allProps];
    
    const thead = table.createTHead();
    const hr = thead.insertRow();
    cols.forEach(c => {
      const th = document.createElement('th');
      th.textContent = c;
      th.style.cssText = 'padding:8px;border-bottom:2px solid #333;text-align:left;color:#888;';
      hr.appendChild(th);
    });
    
    const tbody = table.createTBody();
    for (const node of env.nodes) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = String(node.id);
      tr.insertCell().textContent = node.labels.join(', ');
      for (const prop of allProps) {
        tr.insertCell().textContent = node.properties[prop] || '';
      }
      tr.querySelectorAll('td').forEach(td => {
        (td as HTMLElement).style.cssText = 'padding:6px 8px;border-bottom:1px solid #222;';
      });
    }
  }
  
  container.appendChild(table);
}

// ─── Tree Renderer ───────────────────────────────────────────

function renderTree(env: CypherEnvelope, container: HTMLElement): void {
  const tree = document.createElement('div');
  tree.className = 'a2ui-tree';
  tree.style.cssText = 'font:12px monospace;color:#ccc;padding:16px;';
  
  // Build adjacency
  const children = new Map<number, number[]>();
  const hasParent = new Set<number>();
  
  for (const e of env.edges) {
    if (!children.has(e.startNode)) children.set(e.startNode, []);
    children.get(e.startNode)!.push(e.endNode);
    hasParent.add(e.endNode);
  }
  
  // Roots = nodes without parents
  const roots = env.nodes.filter(n => !hasParent.has(n.id));
  const nodeMap = new Map(env.nodes.map(n => [n.id, n]));
  
  function buildNode(id: number, depth: number): HTMLElement {
    const node = nodeMap.get(id);
    const div = document.createElement('div');
    div.style.marginLeft = `${depth * 20}px`;
    div.style.padding = '4px 0';
    
    const name = node?.properties['name'] || node?.labels[0] || `#${id}`;
    div.innerHTML = `<span style="color:${depth === 0 ? '#00ff88' : '#888'}">${'│ '.repeat(depth)}├─</span> ${name}`;
    
    const kids = children.get(id) || [];
    for (const kid of kids) {
      div.appendChild(buildNode(kid, depth + 1));
    }
    return div;
  }
  
  for (const root of roots) {
    tree.appendChild(buildNode(root.id, 0));
  }
  
  container.appendChild(tree);
}

// ─── Stub renderers (to be expanded) ─────────────────────────

function renderTimeline(env: CypherEnvelope, container: HTMLElement): void {
  container.innerHTML = '<div style="color:#888;padding:16px;font:12px monospace">Timeline renderer: TODO</div>';
  renderTable(env, container); // fallback
}

function renderRadialTree(env: CypherEnvelope, container: HTMLElement): void {
  renderForceGraph(env, container); // reuse force layout for now
}

function renderSankey(env: CypherEnvelope, container: HTMLElement): void {
  container.innerHTML = '<div style="color:#888;padding:16px;font:12px monospace">Sankey renderer: TODO</div>';
  renderTable(env, container);
}

function renderHeatmap(env: CypherEnvelope, container: HTMLElement): void {
  container.innerHTML = '<div style="color:#888;padding:16px;font:12px monospace">Heatmap renderer: TODO</div>';
  renderTable(env, container);
}
