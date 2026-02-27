# A2UI — 64-bit Bidirectional Graph Thin Client

**Chrome extension that makes the browser a protocol-native renderer for Neo4j graph data, with remote desktop casting over the same stream.**

Inspired by how Rust Quarto renders [aiwar.cloud](https://aiwar.cloud) — but live, bidirectional, and protocol-level instead of static site generation.

## Architecture

```
                           64-bit frames
                    ┌──────────────────────────┐
                    │                          │
  ┌─────────────┐   │   ┌──────────────────┐   │   ┌──────────────┐
  │   Chrome     │◄──┼──►│   Rust Backend   │◄──┼──►│   Neo4j      │
  │   Extension  │   │   │   (tonic-web)    │   │   │   (Cypher)   │
  │              │   │   │                  │   │   │              │
  │  TypeScript  │   │   │  • Frame router  │   │   │  • aiwar     │
  │  thin client │   │   │  • Cypher proxy  │   │   │  • sigma     │
  │              │   │   │  • Caster encode │   │   │  • any graph │
  └─────────────┘   │   └──────────────────┘   │   └──────────────┘
                    │                          │
                    │     gRPC-Web (HTTP/1.1)   │
                    └──────────────────────────┘
```

## 64-bit Frame Layout

```
┌─────────────────────────────────────┬─────────────────────────────────────┐
│           bits 63..32               │           bits 31..0                │
│        32 UI BUTTONS                │        32 UI BEHAVIORS             │
│        (user → server)              │        (server → client)           │
├─────────────────────────────────────┼─────────────────────────────────────┤
│ 63 EXEC        55 ZOOM_IN          │ 31 RENDER_GRAPH   23 DIM_OTHERS    │
│ 62 CANCEL      54 ZOOM_OUT         │ 30 RENDER_TABLE   22 EXPAND        │
│ 61 NAV_UP      53 FILTER           │ 29 RENDER_TREE    21 COLLAPSE      │
│ 60 NAV_DOWN    52 SEARCH           │ 28 RENDER_TIMELINE 20 TOAST        │
│ 59 NAV_LEFT    51 REFRESH          │ 27 RENDER_MAP     19 MODAL         │
│ 58 NAV_RIGHT   50 PIN              │ 26 RENDER_CUSTOM  18 SIDEBAR       │
│ 57 SELECT      49 SHARE            │ 25 ANIMATE        17 TOOLTIP       │
│ 56 CONTEXT     48 EDIT             │ 24 HIGHLIGHT      16 LOADING       │
│                47 DELETE            │ 15 ERROR          11 FOCUS         │
│ 46 CREATE      45 UNDO             │ 14 SUCCESS        10 BLUR          │
│ 44 REDO        43 COPY             │ 13 BADGE           9 RESIZE        │
│ 42 PASTE       41 LINK             │ 12 SCROLL_TO       8 THEME_SWAP    │
│ 40 UNLINK      39 GROUP            │  7 LAYOUT_SHIFT    6 DATA_READY    │
│ 38 UNGROUP     37 LAYOUT           │  5 STREAM_START    4 STREAM_END    │
│ 36 FULLSCREEN  35 CAST_START       │  3 CASTER_FRAME    2 CAM_HIT       │
│ 34 CAST_STOP   33 VOICE            │  1 HEARTBEAT       0 ACK           │
│ 32 META                            │                                    │
└─────────────────────────────────────┴─────────────────────────────────────┘
```

## CAM Integration

Every 64-bit frame is content-addressable via XOR binding (same as dragonfly):

```typescript
const frameA = new A2UIFrame().btn(BTN.EXEC).bhv(BHV.RENDER_GRAPH);
const frameB = new A2UIFrame().btn(BTN.FILTER).bhv(BHV.ANIMATE);

// XOR bind (self-inverse)
const bound = frameA.bind(frameB);
const recovered = bound.bind(frameB);  // === frameA

// 48-bit fingerprint (dragonfly compatible)
const fp = frameA.fingerprintHex();  // "0a3f7c2b1e09"

// Hamming distance
const dist = frameA.hamming(frameB);  // 0-64
```

## Caster Mode

Remote desktop reuses the same 64-bit stream:

1. Client sends `BTN.CAST_START` → server starts screen capture
2. Server sends frames with `BHV.CASTER_FRAME` + pixel payload
3. Mouse/keyboard packed into button bits with `BTN.META` modifier
4. Client sends `BTN.CAST_STOP` → server stops capture
5. **Zero protocol overhead** — caster is just another frame type

## Wire Efficiency

| Data | Size | Notes |
|------|------|-------|
| Single frame | 8 bytes | One uint64 |
| Frame + metadata | 24 bytes | seq + ts + frame |
| Cypher envelope | Variable | Protobuf |
| Caster keyframe | ~60KB | WebP compressed 1080p |
| Caster delta | ~2KB | Dirty rects only |
| Heartbeat | 8 bytes | Just BHV.HEARTBEAT bit |

## File Structure

```
a2ui-extension/
├── manifest.json              # Chrome extension manifest v3
├── proto/
│   └── a2ui.proto             # Protocol buffer definitions
├── src/
│   ├── protocol/
│   │   ├── frame.ts           # 64-bit frame codec + CAM
│   │   └── transport.ts       # gRPC-Web client
│   ├── background/
│   │   └── worker.ts          # Service worker (stream manager)
│   ├── content/
│   │   └── renderer.ts        # Cypher → DOM renderers
│   ├── caster/
│   │   └── caster.ts          # Remote desktop module
│   └── server/
│       └── main.rs            # Rust tonic backend
└── README.md
```

## Chrome Web Store Notes

- Manifest V3 compliant
- `host_permissions` scoped to Railway endpoints only
- Single purpose: "Neo4j graph visualization and remote rendering"
- No broad content script injection
- `wasm-unsafe-eval` CSP for potential WASM codec acceleration

## Relationship to Existing Architecture

| Component | Role |
|-----------|------|
| aiwar-neo4j-harvest | Graph data source (Cypher files) |
| ada-consciousness | Sigma graph data source |
| ada-dragonfly | CAM fingerprint provider |
| A2UI Extension | Universal thin client renderer |
| Rust backend (tonic) | Protocol bridge + query proxy |
