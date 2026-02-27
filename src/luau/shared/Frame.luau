--!strict
--[[
    MineCast — A2UI 64-bit Frame Codec for Roblox Luau
    
    Same protocol as Chrome extension, same JIT pattern,
    different renderer. The frame IS the instruction set.
    
    Luau doesn't have native uint64, so we split into two uint32s:
      hi: buttons (32 bits, user input)
      lo: behaviors (32 bits, render commands)
    
    Wire format: 8 bytes = hi(4) + lo(4), big-endian
    This is bit-identical to the TypeScript BigInt version.
]]

local Frame = {}
Frame.__index = Frame

-- ═══════════════════════════════════════════════════════════════
-- BUTTON BITS (hi word, bits 31..0 = protocol bits 63..32)
-- ═══════════════════════════════════════════════════════════════

Frame.BTN = {
    EXEC       = 31, CANCEL     = 30, NAV_UP     = 29, NAV_DOWN   = 28,
    NAV_LEFT   = 27, NAV_RIGHT  = 26, SELECT     = 25, CONTEXT    = 24,
    ZOOM_IN    = 23, ZOOM_OUT   = 22, FILTER     = 21, SEARCH     = 20,
    REFRESH    = 19, PIN        = 18, SHARE      = 17, EDIT       = 16,
    DELETE     = 15, CREATE     = 14, UNDO       = 13, REDO       = 12,
    COPY       = 11, PASTE      = 10, LINK       =  9, UNLINK     =  8,
    GROUP      =  7, UNGROUP    =  6, LAYOUT     =  5, FULLSCREEN =  4,
    CAST_START =  3, CAST_STOP  =  2, VOICE      =  1, META       =  0,
}

-- ═══════════════════════════════════════════════════════════════
-- BEHAVIOR BITS (lo word, bits 31..0 = protocol bits 31..0)
-- ═══════════════════════════════════════════════════════════════

Frame.BHV = {
    RENDER_GRAPH    = 31, RENDER_TABLE    = 30, RENDER_TREE     = 29,
    RENDER_TIMELINE = 28, RENDER_MAP      = 27, RENDER_CUSTOM   = 26,
    ANIMATE         = 25, HIGHLIGHT       = 24, DIM_OTHERS      = 23,
    EXPAND          = 22, COLLAPSE        = 21, TOAST           = 20,
    MODAL           = 19, SIDEBAR         = 18, TOOLTIP         = 17,
    LOADING         = 16, ERROR           = 15, SUCCESS         = 14,
    BADGE           = 13, SCROLL_TO       = 12, FOCUS           = 11,
    BLUR            = 10, RESIZE          =  9, THEME_SWAP      =  8,
    LAYOUT_SHIFT    =  7, DATA_READY      =  6, STREAM_START    =  5,
    STREAM_END      =  4, CASTER_FRAME    =  3, CAM_HIT         =  2,
    HEARTBEAT       =  1, ACK             =  0,
}

-- ═══════════════════════════════════════════════════════════════
-- Constructor
-- ═══════════════════════════════════════════════════════════════

export type A2UIFrame = typeof(setmetatable({} :: {
    hi: number, -- buttons (uint32)
    lo: number, -- behaviors (uint32)
}, Frame))

function Frame.new(): A2UIFrame
    return setmetatable({ hi = 0, lo = 0 }, Frame)
end

function Frame.from(hi: number, lo: number): A2UIFrame
    return setmetatable({ hi = hi, lo = lo }, Frame)
end

-- ═══════════════════════════════════════════════════════════════
-- Bit Operations
-- ═══════════════════════════════════════════════════════════════

function Frame.btn(self: A2UIFrame, bit: number): A2UIFrame
    self.hi = bit32.bor(self.hi, bit32.lshift(1, bit))
    return self
end

function Frame.bhv(self: A2UIFrame, bit: number): A2UIFrame
    self.lo = bit32.bor(self.lo, bit32.lshift(1, bit))
    return self
end

function Frame.clearBtn(self: A2UIFrame, bit: number): A2UIFrame
    self.hi = bit32.band(self.hi, bit32.bnot(bit32.lshift(1, bit)))
    return self
end

function Frame.clearBhv(self: A2UIFrame, bit: number): A2UIFrame
    self.lo = bit32.band(self.lo, bit32.bnot(bit32.lshift(1, bit)))
    return self
end

function Frame.hasBtn(self: A2UIFrame, bit: number): boolean
    return bit32.band(self.hi, bit32.lshift(1, bit)) ~= 0
end

function Frame.hasBhv(self: A2UIFrame, bit: number): boolean
    return bit32.band(self.lo, bit32.lshift(1, bit)) ~= 0
end

-- ═══════════════════════════════════════════════════════════════
-- CAM Operations (identical to TypeScript)
-- ═══════════════════════════════════════════════════════════════

--- XOR bind (self-inverse: A:bind(B):bind(B) == A)
function Frame.bind(self: A2UIFrame, other: A2UIFrame): A2UIFrame
    return Frame.from(
        bit32.bxor(self.hi, other.hi),
        bit32.bxor(self.lo, other.lo)
    )
end

--- Hamming distance (0-64)
function Frame.hamming(self: A2UIFrame, other: A2UIFrame): number
    local xHi = bit32.bxor(self.hi, other.hi)
    local xLo = bit32.bxor(self.lo, other.lo)
    -- popcount via bit manipulation
    local count = 0
    while xHi ~= 0 do
        count += 1
        xHi = bit32.band(xHi, xHi - 1)
    end
    while xLo ~= 0 do
        count += 1
        xLo = bit32.band(xLo, xLo - 1)
    end
    return count
end

--- 48-bit fingerprint (compatible with dragonfly)
--- Returns as two numbers: fpHi(16 bits), fpLo(32 bits)
function Frame.fingerprint(self: A2UIFrame): (number, number)
    local high16 = bit32.rshift(self.hi, 16)
    local fpHi = bit32.band(bit32.bxor(bit32.band(self.hi, 0xFFFF), high16), 0xFFFF)
    local fpLo = self.lo
    return fpHi, fpLo
end

--- Fingerprint as 12-char hex string
function Frame.fingerprintHex(self: A2UIFrame): string
    local fpHi, fpLo = self:fingerprint()
    return string.format("%04x%08x", fpHi, fpLo)
end

-- ═══════════════════════════════════════════════════════════════
-- Wire Format (8 bytes, big-endian, gRPC-Web compatible)
-- ═══════════════════════════════════════════════════════════════

--- Pack to 8-byte string
function Frame.pack(self: A2UIFrame): string
    return string.pack(">I4I4", self.hi, self.lo)
end

--- Unpack from 8-byte string
function Frame.unpack(data: string): A2UIFrame
    local hi, lo = string.unpack(">I4I4", data)
    return Frame.from(hi, lo)
end

--- Pack with sequence + timestamp (24 bytes, matches FrameCodec)
function Frame.packFull(self: A2UIFrame, seq: number, ts: number): string
    -- seq and ts as two uint32 pairs (Luau doesn't have uint64)
    local seqHi = math.floor(seq / 0x100000000)
    local seqLo = seq % 0x100000000
    local tsHi = math.floor(ts / 0x100000000)
    local tsLo = ts % 0x100000000
    return string.pack(">I4I4I4I4I4I4", seqHi, seqLo, tsHi, tsLo, self.hi, self.lo)
end

-- ═══════════════════════════════════════════════════════════════
-- Debug
-- ═══════════════════════════════════════════════════════════════

function Frame.__tostring(self: A2UIFrame): string
    local parts = {}
    for name, bit in pairs(Frame.BTN) do
        if self:hasBtn(bit) then table.insert(parts, "BTN." .. name) end
    end
    for name, bit in pairs(Frame.BHV) do
        if self:hasBhv(bit) then table.insert(parts, "BHV." .. name) end
    end
    return string.format("Frame(%08x:%08x) [%s]", self.hi, self.lo, table.concat(parts, ", "))
end

return Frame
