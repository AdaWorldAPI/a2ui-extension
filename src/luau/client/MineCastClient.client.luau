--!strict
--[[
    MineCast Client — Roblox LocalScript
    
    Player input → 64-bit frame → JIT → local prediction + server send
    
    The client does TWO things:
    1. Captures input, packs into 64-bit frames, sends to server
    2. Runs local JIT for instant feedback (server corrects later)
    
    This is exactly how the Chrome extension works, 
    but with Roblox input and rendering instead of DOM/WebGPU.
]]

local Players = game:GetService("Players")
local UserInputService = game:GetService("UserInputService")
local RunService = game:GetService("RunService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local StarterGui = game:GetService("StarterGui")

local Frame = require(ReplicatedStorage.shared.Frame)
local JIT = require(ReplicatedStorage.shared.JIT)

local player = Players.LocalPlayer
local camera = workspace.CurrentCamera

-- Remote events
local frameEvent = ReplicatedStorage:WaitForChild("A2UIFrame") :: RemoteEvent
local cypherEvent = ReplicatedStorage:WaitForChild("A2UICypher") :: RemoteEvent

-- ═══════════════════════════════════════════════════════════════
-- Local JIT Instance
-- ═══════════════════════════════════════════════════════════════

local jit = JIT.new()
local BTN = Frame.BTN
local BHV = Frame.BHV

-- ═══════════════════════════════════════════════════════════════
-- Input Mapping
-- ═══════════════════════════════════════════════════════════════

local KEY_MAP: { [Enum.KeyCode]: number } = {
    [Enum.KeyCode.W]          = BTN.NAV_UP,
    [Enum.KeyCode.S]          = BTN.NAV_DOWN,
    [Enum.KeyCode.A]          = BTN.NAV_LEFT,
    [Enum.KeyCode.D]          = BTN.NAV_RIGHT,
    [Enum.KeyCode.Space]      = BTN.EXEC,      -- jump / confirm
    [Enum.KeyCode.E]          = BTN.SELECT,     -- interact / inspect
    [Enum.KeyCode.Q]          = BTN.CONTEXT,    -- context menu
    [Enum.KeyCode.F]          = BTN.FULLSCREEN, -- toggle fly
    [Enum.KeyCode.Tab]        = BTN.LAYOUT,     -- cycle view mode
    [Enum.KeyCode.Escape]     = BTN.CANCEL,     -- menu / cancel
    [Enum.KeyCode.R]          = BTN.REFRESH,    -- reload graph
    [Enum.KeyCode.Z]          = BTN.UNDO,
    [Enum.KeyCode.Y]          = BTN.REDO,
    [Enum.KeyCode.C]          = BTN.COPY,       -- copy node info
    [Enum.KeyCode.Slash]      = BTN.SEARCH,     -- Cypher prompt
    [Enum.KeyCode.G]          = BTN.GROUP,       -- group nodes
    [Enum.KeyCode.B]          = BTN.PIN,         -- bookmark
    [Enum.KeyCode.LeftShift]  = BTN.META,        -- modifier
    [Enum.KeyCode.One]        = BTN.ZOOM_IN,
    [Enum.KeyCode.Two]        = BTN.ZOOM_OUT,
}

local keysDown: { [Enum.KeyCode]: boolean } = {}
local mouseDown = { left = false, right = false }

-- ═══════════════════════════════════════════════════════════════
-- Input Handlers
-- ═══════════════════════════════════════════════════════════════

UserInputService.InputBegan:Connect(function(input, gameProcessed)
    if gameProcessed then return end
    
    if input.UserInputType == Enum.UserInputType.Keyboard then
        keysDown[input.KeyCode] = true
        
        -- Cypher prompt on /
        if input.KeyCode == Enum.KeyCode.Slash then
            openCypherPrompt()
        end
    elseif input.UserInputType == Enum.UserInputType.MouseButton1 then
        mouseDown.left = true
    elseif input.UserInputType == Enum.UserInputType.MouseButton2 then
        mouseDown.right = true
    end
end)

UserInputService.InputEnded:Connect(function(input)
    if input.UserInputType == Enum.UserInputType.Keyboard then
        keysDown[input.KeyCode] = nil
    elseif input.UserInputType == Enum.UserInputType.MouseButton1 then
        mouseDown.left = false
    elseif input.UserInputType == Enum.UserInputType.MouseButton2 then
        mouseDown.right = false
    end
end)

-- ═══════════════════════════════════════════════════════════════
-- Frame Builder (runs every tick)
-- ═══════════════════════════════════════════════════════════════

local seq = 0

local function buildFrame(): Frame.A2UIFrame?
    local frame = Frame.new()
    local hasInput = false
    
    -- Map held keys to button bits
    for keyCode, btnBit in pairs(KEY_MAP) do
        if keysDown[keyCode] then
            frame:btn(btnBit)
            hasInput = true
        end
    end
    
    -- Mouse → create/destroy
    if mouseDown.left then
        frame:btn(BTN.CREATE)
        frame:bhv(BHV.ANIMATE)
        hasInput = true
    end
    if mouseDown.right then
        frame:btn(BTN.DELETE)
        frame:bhv(BHV.ANIMATE)
        hasInput = true
    end
    
    -- Add behavior hints
    if hasInput then
        frame:bhv(BHV.ANIMATE)
        
        -- Selection implies highlight
        if frame:hasBtn(BTN.SELECT) then
            frame:bhv(BHV.HIGHLIGHT)
            frame:bhv(BHV.EXPAND)
        end
    end
    
    return if hasInput then frame else nil
end

-- ═══════════════════════════════════════════════════════════════
-- JIT Execution (local prediction)
-- ═══════════════════════════════════════════════════════════════

local function executeOps(ops: { any }): ()
    for _, op in ipairs(ops) do
        if op.type == "highlight" then
            highlightTarget()
        elseif op.type == "lod_change" then
            -- Adjust render distance
            if camera then
                -- Toggle between near/far view
            end
        elseif op.type == "state" and op.key == "inspect" then
            inspectTarget()
        end
        -- Camera movement handled by Roblox character controller
        -- Block placement handled by server (authoritative)
    end
end

-- ═══════════════════════════════════════════════════════════════
-- Interaction
-- ═══════════════════════════════════════════════════════════════

local highlightedPart: Instance? = nil
local highlight: Highlight? = nil

function highlightTarget(): ()
    -- Raycast from camera
    local mouse = UserInputService:GetMouseLocation()
    local ray = camera:ViewportPointToRay(mouse.X, mouse.Y)
    local params = RaycastParams.new()
    params.FilterType = Enum.RaycastFilterType.Include
    
    local worldFolder = workspace:FindFirstChild("MineCastWorld")
    if worldFolder then
        params.FilterDescendantsInstances = { worldFolder }
    end
    
    local result = workspace:Raycast(ray.Origin, ray.Direction * 500, params)
    
    -- Clear previous highlight
    if highlight then
        highlight:Destroy()
        highlight = nil
    end
    
    if result and result.Instance then
        highlightedPart = result.Instance
        highlight = Instance.new("Highlight")
        highlight.FillColor = Color3.fromRGB(0, 255, 136)
        highlight.FillTransparency = 0.7
        highlight.OutlineColor = Color3.fromRGB(255, 255, 255)
        highlight.Adornee = result.Instance
        highlight.Parent = result.Instance
        
        -- Update JIT cursor
        jit:setCursor(result.Position)
        jit:setSelectedTarget(result.Instance)
    end
end

function inspectTarget(): ()
    if not highlightedPart then return end
    
    local nodeId = highlightedPart:GetAttribute("nodeId")
    if nodeId then
        -- Show node info in GUI
        showNodeInfo(highlightedPart)
    end
end

-- ═══════════════════════════════════════════════════════════════
-- Node Info Panel
-- ═══════════════════════════════════════════════════════════════

local infoGui: ScreenGui? = nil

function showNodeInfo(part: Instance): ()
    if infoGui then infoGui:Destroy() end
    
    infoGui = Instance.new("ScreenGui")
    infoGui.Name = "NodeInfo"
    infoGui.Parent = player.PlayerGui
    
    local panel = Instance.new("Frame")
    panel.Size = UDim2.new(0, 300, 0, 400)
    panel.Position = UDim2.new(1, -320, 0, 20)
    panel.BackgroundColor3 = Color3.fromRGB(20, 20, 25)
    panel.BackgroundTransparency = 0.1
    panel.BorderSizePixel = 0
    panel.Parent = infoGui
    
    local corner = Instance.new("UICorner")
    corner.CornerRadius = UDim.new(0, 8)
    corner.Parent = panel
    
    -- Node attributes
    local y = 10
    local attrs = {
        "nodeId", "label", "receptor", "mcclelland_stage",
        "rubicon_phase", "qualia_mask", "exposure_level",
    }
    
    for _, attr in ipairs(attrs) do
        local value = part:GetAttribute(attr)
        if value ~= nil and value ~= "" then
            local label = Instance.new("TextLabel")
            label.Size = UDim2.new(1, -20, 0, 20)
            label.Position = UDim2.new(0, 10, 0, y)
            label.BackgroundTransparency = 1
            label.Text = string.format("%s: %s", attr, tostring(value))
            label.TextColor3 = Color3.fromRGB(200, 200, 200)
            label.TextXAlignment = Enum.TextXAlignment.Left
            label.Font = Enum.Font.Code
            label.TextSize = 12
            label.Parent = panel
            y += 22
        end
    end
    
    -- Edge info
    local edgeType = part:GetAttribute("edgeType")
    if edgeType then
        for _, attr in ipairs({"edgeType", "phase", "opacity", "motive", "leverage_direction"}) do
            local value = part:GetAttribute(attr)
            if value ~= nil and value ~= "" then
                local label = Instance.new("TextLabel")
                label.Size = UDim2.new(1, -20, 0, 20)
                label.Position = UDim2.new(0, 10, 0, y)
                label.BackgroundTransparency = 1
                label.Text = string.format("%s: %s", attr, tostring(value))
                label.TextColor3 = Color3.fromRGB(200, 200, 200)
                label.TextXAlignment = Enum.TextXAlignment.Left
                label.Font = Enum.Font.Code
                label.TextSize = 12
                label.Parent = panel
                y += 22
            end
        end
    end
    
    -- Auto-close after 5 seconds
    task.delay(5, function()
        if infoGui then infoGui:Destroy(); infoGui = nil end
    end)
end

-- ═══════════════════════════════════════════════════════════════
-- Cypher Prompt
-- ═══════════════════════════════════════════════════════════════

function openCypherPrompt(): ()
    if infoGui then infoGui:Destroy() end
    
    infoGui = Instance.new("ScreenGui")
    infoGui.Name = "CypherPrompt"
    infoGui.Parent = player.PlayerGui
    
    local box = Instance.new("TextBox")
    box.Size = UDim2.new(0.6, 0, 0, 40)
    box.Position = UDim2.new(0.2, 0, 0.9, 0)
    box.BackgroundColor3 = Color3.fromRGB(20, 20, 25)
    box.TextColor3 = Color3.fromRGB(0, 255, 136)
    box.PlaceholderText = "MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 100"
    box.PlaceholderColor3 = Color3.fromRGB(60, 60, 60)
    box.Font = Enum.Font.Code
    box.TextSize = 14
    box.Text = ""
    box.ClearTextOnFocus = false
    box.Parent = infoGui
    
    local corner = Instance.new("UICorner")
    corner.CornerRadius = UDim.new(0, 6)
    corner.Parent = box
    
    box:CaptureFocus()
    
    box.FocusLost:Connect(function(enterPressed)
        if enterPressed and box.Text ~= "" then
            -- Send Cypher query to server
            cypherEvent:FireServer(box.Text)
        end
        if infoGui then infoGui:Destroy(); infoGui = nil end
    end)
end

-- ═══════════════════════════════════════════════════════════════
-- HUD (frame stats)
-- ═══════════════════════════════════════════════════════════════

local hudGui = Instance.new("ScreenGui")
hudGui.Name = "MineCastHUD"
hudGui.Parent = player.PlayerGui

local statsLabel = Instance.new("TextLabel")
statsLabel.Size = UDim2.new(0, 250, 0, 60)
statsLabel.Position = UDim2.new(0, 10, 0, 10)
statsLabel.BackgroundColor3 = Color3.fromRGB(0, 0, 0)
statsLabel.BackgroundTransparency = 0.5
statsLabel.TextColor3 = Color3.fromRGB(0, 255, 136)
statsLabel.Font = Enum.Font.Code
statsLabel.TextSize = 11
statsLabel.TextXAlignment = Enum.TextXAlignment.Left
statsLabel.TextYAlignment = Enum.TextYAlignment.Top
statsLabel.Text = "MineCast v0.1"
statsLabel.Parent = hudGui

local corner = Instance.new("UICorner")
corner.CornerRadius = UDim.new(0, 6)
corner.Parent = statsLabel

local padding = Instance.new("UIPadding")
padding.PaddingLeft = UDim.new(0, 8)
padding.PaddingTop = UDim.new(0, 6)
padding.Parent = statsLabel

-- ═══════════════════════════════════════════════════════════════
-- Main Loop (Heartbeat = every frame)
-- ═══════════════════════════════════════════════════════════════

local frameCounter = 0
local lastStatsUpdate = 0

RunService.Heartbeat:Connect(function(dt)
    frameCounter += 1
    
    -- Build frame from current input state
    local frame = buildFrame()
    
    if frame then
        -- Local JIT (instant feedback)
        local ops = jit:execute(frame)
        executeOps(ops)
        
        -- Send to server (authoritative)
        frameEvent:FireServer(frame.hi, frame.lo)
        
        seq += 1
    end
    
    -- Update HUD every 30 frames
    if frameCounter - lastStatsUpdate >= 30 then
        lastStatsUpdate = frameCounter
        local stats = jit:stats()
        statsLabel.Text = string.format(
            "MineCast v0.1\nJIT: %d traces (%d hot)\nFrames: %d | FP: %s",
            stats.traces, stats.hotTraces, stats.totalFrames,
            if frame then frame:fingerprintHex() else "idle"
        )
    end
end)

-- ═══════════════════════════════════════════════════════════════
-- Server → Client frame events
-- ═══════════════════════════════════════════════════════════════

frameEvent.OnClientEvent:Connect(function(hi: number, lo: number)
    local frame = Frame.from(hi, lo)
    local ops = jit:execute(frame)
    executeOps(ops)
end)

print("[MineCast] Client ready. Press / for Cypher prompt.")
