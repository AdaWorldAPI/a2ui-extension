--!strict
--[[
    MineCast JIT — Compiles 64-bit frames into batched Roblox Instance operations
    
    Same architecture as TypeScript JIT:
      Frame → Pattern Match → CompiledOp → Roblox API
    
    Hot path detection via CAM fingerprint trace cache.
    Repeated frame sequences get compiled into BulkMoveTo / batch Instance ops.
    
    This is where a Roblox experience becomes a protocol-native thin client.
]]

local Frame = require(script.Parent.Parent.shared.Frame)

local JIT = {}
JIT.__index = JIT

-- ═══════════════════════════════════════════════════════════════
-- Compiled Operations (Roblox-native)
-- ═══════════════════════════════════════════════════════════════

export type CompiledOp = 
    { type: "noop" }
    | { type: "move_camera", dx: number, dy: number, dz: number }
    | { type: "batch_move_camera", dx: number, dy: number, dz: number }
    | { type: "place_block", position: Vector3, blockType: string, color: Color3 }
    | { type: "batch_place", blocks: {{ position: Vector3, blockType: string, color: Color3 }} }
    | { type: "destroy_block", position: Vector3 }
    | { type: "batch_destroy", positions: { Vector3 } }
    | { type: "highlight", target: Instance? }
    | { type: "lod_change", direction: string }
    | { type: "state", key: string, value: any }
    | { type: "render_graph", data: any }
    | { type: "caster_blit" }
    | { type: "sequence", ops: { CompiledOp } }

-- ═══════════════════════════════════════════════════════════════
-- Pattern Table
-- ═══════════════════════════════════════════════════════════════

type Pattern = {
    btnRequired: number,  -- hi bits that MUST be set
    bhvRequired: number,  -- lo bits that MUST be set
    btnForbidden: number, -- hi bits that MUST NOT be set
    priority: number,
    emit: (frame: Frame.A2UIFrame, context: JITContext) -> CompiledOp,
}

type JITContext = {
    pendingData: any,
    cursor: Vector3,
    selectedBlock: string,
    selectedTarget: Instance?,
    frameCount: number,
}

local BTN = Frame.BTN
local BHV = Frame.BHV

local function bit(n: number): number
    return bit32.lshift(1, n)
end

local PATTERNS: { Pattern } = {
    -- Caster (highest priority)
    {
        btnRequired = 0,
        bhvRequired = bit(BHV.CASTER_FRAME),
        btnForbidden = 0,
        priority = 200,
        emit = function() return { type = "caster_blit" } end,
    },
    
    -- Render graph data
    {
        btnRequired = bit(BTN.EXEC),
        bhvRequired = bit32.bor(bit(BHV.RENDER_GRAPH), bit(BHV.DATA_READY)),
        btnForbidden = 0,
        priority = 100,
        emit = function(_frame, ctx)
            return { type = "render_graph", data = ctx.pendingData }
        end,
    },
    
    -- Navigation (batchable)
    {
        btnRequired = bit(BTN.NAV_UP),
        bhvRequired = 0,
        btnForbidden = bit(BTN.META),
        priority = 50,
        emit = function() return { type = "move_camera", dx = 0, dy = 0, dz = -1 } end,
    },
    {
        btnRequired = bit(BTN.NAV_DOWN),
        bhvRequired = 0,
        btnForbidden = bit(BTN.META),
        priority = 50,
        emit = function() return { type = "move_camera", dx = 0, dy = 0, dz = 1 } end,
    },
    {
        btnRequired = bit(BTN.NAV_LEFT),
        bhvRequired = 0,
        btnForbidden = bit(BTN.META),
        priority = 50,
        emit = function() return { type = "move_camera", dx = -1, dy = 0, dz = 0 } end,
    },
    {
        btnRequired = bit(BTN.NAV_RIGHT),
        bhvRequired = 0,
        btnForbidden = bit(BTN.META),
        priority = 50,
        emit = function() return { type = "move_camera", dx = 1, dy = 0, dz = 0 } end,
    },
    
    -- Jump
    {
        btnRequired = bit(BTN.EXEC),
        bhvRequired = bit(BHV.ANIMATE),
        btnForbidden = bit(BTN.META),
        priority = 55,
        emit = function() return { type = "move_camera", dx = 0, dy = 1, dz = 0 } end,
    },
    
    -- Place block
    {
        btnRequired = bit(BTN.CREATE),
        bhvRequired = bit(BHV.ANIMATE),
        btnForbidden = 0,
        priority = 80,
        emit = function(_frame, ctx)
            return {
                type = "place_block",
                position = ctx.cursor,
                blockType = ctx.selectedBlock,
                color = Color3.fromRGB(78, 205, 196),
            }
        end,
    },
    
    -- Destroy block
    {
        btnRequired = bit(BTN.DELETE),
        bhvRequired = bit(BHV.ANIMATE),
        btnForbidden = 0,
        priority = 80,
        emit = function(_frame, ctx)
            return { type = "destroy_block", position = ctx.cursor }
        end,
    },
    
    -- Inspect / highlight
    {
        btnRequired = bit(BTN.SELECT),
        bhvRequired = bit32.bor(bit(BHV.HIGHLIGHT), bit(BHV.EXPAND)),
        btnForbidden = 0,
        priority = 70,
        emit = function(_frame, ctx)
            return { type = "highlight", target = ctx.selectedTarget }
        end,
    },
    
    -- LOD
    {
        btnRequired = bit(BTN.ZOOM_IN),
        bhvRequired = bit(BHV.ANIMATE),
        btnForbidden = 0,
        priority = 60,
        emit = function() return { type = "lod_change", direction = "increase" } end,
    },
    {
        btnRequired = bit(BTN.ZOOM_OUT),
        bhvRequired = bit(BHV.ANIMATE),
        btnForbidden = 0,
        priority = 60,
        emit = function() return { type = "lod_change", direction = "decrease" } end,
    },
    
    -- Heartbeat
    {
        btnRequired = 0,
        bhvRequired = bit(BHV.HEARTBEAT),
        btnForbidden = 0,
        priority = 1,
        emit = function() return { type = "noop" } end,
    },
}

-- Sort by priority descending
table.sort(PATTERNS, function(a, b) return a.priority > b.priority end)

-- ═══════════════════════════════════════════════════════════════
-- JIT Compiler
-- ═══════════════════════════════════════════════════════════════

type CompiledTrace = {
    fingerprint: string,
    ops: { CompiledOp },
    hitCount: number,
    lastUsed: number,
    optimized: { CompiledOp },
}

export type MineCastJIT = typeof(setmetatable({} :: {
    traceBuffer: { Frame.A2UIFrame },
    traceCache: { [string]: CompiledTrace },
    context: JITContext,
    TRACE_WINDOW: number,
    HOT_THRESHOLD: number,
    CACHE_MAX: number,
}, JIT))

function JIT.new(): MineCastJIT
    return setmetatable({
        traceBuffer = {},
        traceCache = {},
        context = {
            pendingData = nil,
            cursor = Vector3.new(0, 0, 0),
            selectedBlock = "stone",
            selectedTarget = nil,
            frameCount = 0,
        },
        TRACE_WINDOW = 8,
        HOT_THRESHOLD = 3,
        CACHE_MAX = 256,
    }, JIT)
end

--- Feed a frame, get compiled ops back
function JIT.execute(self: MineCastJIT, frame: Frame.A2UIFrame): { CompiledOp }
    self.context.frameCount += 1
    
    -- Ring buffer
    table.insert(self.traceBuffer, frame)
    if #self.traceBuffer > self.TRACE_WINDOW then
        table.remove(self.traceBuffer, 1)
    end
    
    -- Check trace cache (hot path)
    local traceKey = self:_traceFingerprint()
    local cached = self.traceCache[traceKey]
    if cached and cached.hitCount >= self.HOT_THRESHOLD then
        cached.hitCount += 1
        cached.lastUsed = os.clock()
        return cached.optimized
    end
    
    -- Interpret single frame
    local op = self:_interpret(frame)
    
    -- Record trace
    if cached then
        cached.hitCount += 1
        table.insert(cached.ops, op)
        if cached.hitCount == self.HOT_THRESHOLD then
            cached.optimized = self:_optimize(cached.ops)
        end
    else
        self.traceCache[traceKey] = {
            fingerprint = traceKey,
            ops = { op },
            hitCount = 1,
            lastUsed = os.clock(),
            optimized = { op },
        }
    end
    
    -- Evict
    local cacheSize = 0
    for _ in pairs(self.traceCache) do cacheSize += 1 end
    if cacheSize > self.CACHE_MAX then
        self:_evictCold()
    end
    
    return { op }
end

--- Single frame → pattern match
function JIT._interpret(self: MineCastJIT, frame: Frame.A2UIFrame): CompiledOp
    for _, pattern in ipairs(PATTERNS) do
        -- Check required button bits
        if pattern.btnRequired ~= 0 and bit32.band(frame.hi, pattern.btnRequired) ~= pattern.btnRequired then
            continue
        end
        -- Check required behavior bits
        if pattern.bhvRequired ~= 0 and bit32.band(frame.lo, pattern.bhvRequired) ~= pattern.bhvRequired then
            continue
        end
        -- Check forbidden button bits
        if pattern.btnForbidden ~= 0 and bit32.band(frame.hi, pattern.btnForbidden) ~= 0 then
            continue
        end
        -- Match!
        return pattern.emit(frame, self.context)
    end
    return { type = "noop" }
end

--- Batch consecutive identical ops
function JIT._optimize(self: MineCastJIT, ops: { CompiledOp }): { CompiledOp }
    if #ops <= 1 then return ops end
    
    local result: { CompiledOp } = {}
    local i = 1
    
    while i <= #ops do
        local op = ops[i]
        
        -- Batch camera moves
        if op.type == "move_camera" then
            local dx, dy, dz = op.dx, op.dy, op.dz
            local j = i + 1
            while j <= #ops and ops[j].type == "move_camera" do
                local next = ops[j] :: any
                dx += next.dx
                dy += next.dy
                dz += next.dz
                j += 1
            end
            if j - i > 1 then
                table.insert(result, { type = "batch_move_camera", dx = dx, dy = dy, dz = dz })
            else
                table.insert(result, op)
            end
            i = j
            continue
        end
        
        -- Batch block placements
        if op.type == "place_block" then
            local blocks = {{ position = op.position, blockType = op.blockType, color = op.color }}
            local j = i + 1
            while j <= #ops and ops[j].type == "place_block" do
                local next = ops[j] :: any
                table.insert(blocks, { position = next.position, blockType = next.blockType, color = next.color })
                j += 1
            end
            if #blocks > 1 then
                table.insert(result, { type = "batch_place", blocks = blocks })
            else
                table.insert(result, op)
            end
            i = j
            continue
        end
        
        -- Batch destroys
        if op.type == "destroy_block" then
            local positions = { op.position }
            local j = i + 1
            while j <= #ops and ops[j].type == "destroy_block" do
                table.insert(positions, (ops[j] :: any).position)
                j += 1
            end
            if #positions > 1 then
                table.insert(result, { type = "batch_destroy", positions = positions })
            else
                table.insert(result, op)
            end
            i = j
            continue
        end
        
        -- Skip noops
        if op.type ~= "noop" then
            table.insert(result, op)
        end
        i += 1
    end
    
    return result
end

--- XOR-fold trace buffer into fingerprint
function JIT._traceFingerprint(self: MineCastJIT): string
    if #self.traceBuffer == 0 then return "0" end
    local folded = self.traceBuffer[1]
    for i = 2, #self.traceBuffer do
        folded = folded:bind(self.traceBuffer[i])
    end
    return folded:fingerprintHex()
end

--- Remove least recently used traces
function JIT._evictCold(self: MineCastJIT): ()
    local entries: { { key: string, lastUsed: number } } = {}
    for key, trace in pairs(self.traceCache) do
        table.insert(entries, { key = key, lastUsed = trace.lastUsed })
    end
    table.sort(entries, function(a, b) return a.lastUsed < b.lastUsed end)
    for i = 1, math.floor(self.CACHE_MAX / 4) do
        if entries[i] then
            self.traceCache[entries[i].key] = nil
        end
    end
end

-- ─── Context Setters ────────────────────────────────────

function JIT.setData(self: MineCastJIT, data: any): ()
    self.context.pendingData = data
end

function JIT.setCursor(self: MineCastJIT, pos: Vector3): ()
    self.context.cursor = pos
end

function JIT.setSelectedBlock(self: MineCastJIT, block: string): ()
    self.context.selectedBlock = block
end

function JIT.setSelectedTarget(self: MineCastJIT, target: Instance?): ()
    self.context.selectedTarget = target
end

function JIT.stats(self: MineCastJIT): { traces: number, hotTraces: number, totalFrames: number }
    local total, hot = 0, 0
    for _, trace in pairs(self.traceCache) do
        total += 1
        if trace.hitCount >= self.HOT_THRESHOLD then hot += 1 end
    end
    return { traces = total, hotTraces = hot, totalFrames = self.context.frameCount }
end

return JIT
