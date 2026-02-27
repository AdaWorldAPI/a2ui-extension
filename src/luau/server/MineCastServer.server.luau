--!strict
--[[
    MineCast Server — Roblox ServerScript
    
    Connects to A2UI Rust backend via HttpService (gRPC-Web/JSON fallback),
    receives CypherEnvelopes, generates voxel world from graph topology.
    
    Players see Neo4j nodes as buildings, edges as bridges.
    Same data as aiwar.cloud, but walkable.
    
    Architecture:
      Rust Backend (tonic-web)
           │ HttpService POST (JSON envelope)
           ▼
      This ServerScript
           │ generates Parts from graph
           │ streams 64-bit frames to clients via RemoteEvent
           ▼
      Roblox Workspace
]]

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Frame = require(ReplicatedStorage.shared.Frame)
local JIT = require(ReplicatedStorage.shared.JIT)

-- ═══════════════════════════════════════════════════════════════
-- Configuration
-- ═══════════════════════════════════════════════════════════════

local CONFIG = {
    ENDPOINT = "https://a2ui-production.up.railway.app",
    POLL_INTERVAL = 1.0,  -- seconds between server polls
    CHUNK_SIZE = 16,
    BLOCK_SIZE = 4,       -- studs per voxel
    MAX_RENDER_DISTANCE = 256,
}

-- ═══════════════════════════════════════════════════════════════
-- Transport (HttpService → Rust backend)
-- ═══════════════════════════════════════════════════════════════

local Transport = {}

function Transport.handshake(): { version: number, databases: { string } }?
    local ok, response = pcall(function()
        return HttpService:RequestAsync({
            Url = CONFIG.ENDPOINT .. "/a2ui.A2UI/Handshake",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["X-Grpc-Web"] = "1",
            },
            Body = HttpService:JSONEncode({
                version = 1,
                supports_caster = false,
                supports_cam = true,
                supported_renders = { "RENDER_GRAPH", "RENDER_CUSTOM" },
                max_fps = 60,
            }),
        })
    end)
    if ok and response.Success then
        return HttpService:JSONDecode(response.Body)
    end
    warn("[MineCast] Handshake failed:", response and response.StatusCode)
    return nil
end

function Transport.cypher(query: string, params: { [string]: string }?): any?
    local ok, response = pcall(function()
        return HttpService:RequestAsync({
            Url = CONFIG.ENDPOINT .. "/a2ui.A2UI/CypherQuery",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
            },
            Body = HttpService:JSONEncode({
                cypher = query,
                params = params or {},
                hint = 6, -- RENDER_FORCE
            }),
        })
    end)
    if ok and response.Success then
        return HttpService:JSONDecode(response.Body)
    end
    warn("[MineCast] Cypher failed:", response and response.StatusCode)
    return nil
end

function Transport.sendFrame(frame: Frame.A2UIFrame): ()
    pcall(function()
        HttpService:RequestAsync({
            Url = CONFIG.ENDPOINT .. "/a2ui.A2UI/Stream",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/octet-stream",
                ["X-Grpc-Web"] = "1",
            },
            Body = frame:pack(),
        })
    end)
end

-- ═══════════════════════════════════════════════════════════════
-- Voxel World Builder
-- ═══════════════════════════════════════════════════════════════

local WorldBuilder = {}

-- Block type → material + color
local BLOCK_STYLES: { [string]: { material: Enum.Material, color: Color3 } } = {
    N_People       = { material = Enum.Material.Neon,        color = Color3.fromRGB(255, 107, 107) },
    N_Systems      = { material = Enum.Material.Metal,       color = Color3.fromRGB(78, 205, 196) },
    N_Civic        = { material = Enum.Material.Glass,       color = Color3.fromRGB(69, 183, 209) },
    N_Stakeholders = { material = Enum.Material.Marble,      color = Color3.fromRGB(150, 206, 180) },
    N_Historical   = { material = Enum.Material.Wood,        color = Color3.fromRGB(221, 160, 221) },
    edge_ENABLING  = { material = Enum.Material.Glass,       color = Color3.fromRGB(78, 205, 196) },
    edge_LOCKED    = { material = Enum.Material.Concrete,    color = Color3.fromRGB(255, 200, 50) },
    edge_WEAPONIZED = { material = Enum.Material.Neon,       color = Color3.fromRGB(255, 50, 50) },
    ground         = { material = Enum.Material.Slate,       color = Color3.fromRGB(40, 40, 45) },
    core           = { material = Enum.Material.Neon,        color = Color3.fromRGB(255, 255, 255) },
}

-- Container for all world parts
local worldFolder = Instance.new("Folder")
worldFolder.Name = "MineCastWorld"
worldFolder.Parent = workspace

--- Force layout (2D positions for nodes)
function WorldBuilder.forceLayout(nodes: any, edges: any): { [number]: { x: number, z: number } }
    local positions: { [number]: { x: number, z: number, vx: number, vz: number } } = {}
    local scale = 8 * CONFIG.BLOCK_SIZE
    
    -- Circular init
    for i, node in ipairs(nodes) do
        local angle = (i - 1) / #nodes * math.pi * 2
        local r = math.sqrt(#nodes) * scale
        positions[node.id] = {
            x = math.cos(angle) * r,
            z = math.sin(angle) * r,
            vx = 0, vz = 0,
        }
    end
    
    -- 50 iterations of force simulation
    for iter = 1, 50 do
        local cooling = 1 - iter / 50
        
        for _, a in ipairs(nodes) do
            for _, b in ipairs(nodes) do
                if a.id >= b.id then continue end
                local pa, pb = positions[a.id], positions[b.id]
                if not pa or not pb then continue end
                local dx, dz = pb.x - pa.x, pb.z - pa.z
                local d = math.max(1, math.sqrt(dx*dx + dz*dz))
                local force = (scale * scale * 50) / (d * d) * cooling
                local fx, fz = (dx/d) * force, (dz/d) * force
                pa.vx -= fx; pa.vz -= fz
                pb.vx += fx; pb.vz += fz
            end
        end
        
        for _, edge in ipairs(edges) do
            local pa, pb = positions[edge.start_node], positions[edge.end_node]
            if not pa or not pb then continue end
            local dx, dz = pb.x - pa.x, pb.z - pa.z
            local d = math.max(1, math.sqrt(dx*dx + dz*dz))
            local force = (d / scale) * 0.1 * cooling
            pa.vx += (dx/d) * force; pa.vz += (dz/d) * force
            pb.vx -= (dx/d) * force; pb.vz -= (dz/d) * force
        end
        
        for _, pos in pairs(positions) do
            pos.x += pos.vx; pos.z += pos.vz
            pos.vx *= 0.8; pos.vz *= 0.8
        end
    end
    
    -- Round to grid
    local result: { [number]: { x: number, z: number } } = {}
    for id, pos in pairs(positions) do
        result[id] = {
            x = math.round(pos.x / CONFIG.BLOCK_SIZE) * CONFIG.BLOCK_SIZE,
            z = math.round(pos.z / CONFIG.BLOCK_SIZE) * CONFIG.BLOCK_SIZE,
        }
    end
    return result
end

--- Build a node as a 3D structure
function WorldBuilder.buildNode(node: any, pos: { x: number, z: number }): ()
    local label = node.labels and node.labels[1] or "default"
    local style = BLOCK_STYLES[label] or BLOCK_STYLES.ground
    local exposure = (node.exposure_level or 3)
    local height = math.max(3, math.round(exposure * 3)) * CONFIG.BLOCK_SIZE
    local baseSize = 3 * CONFIG.BLOCK_SIZE
    
    -- Main structure (tower)
    local tower = Instance.new("Part")
    tower.Name = "Node_" .. tostring(node.id)
    tower.Size = Vector3.new(baseSize * 2, height, baseSize * 2)
    tower.Position = Vector3.new(pos.x, height / 2, pos.z)
    tower.Anchored = true
    tower.Material = style.material
    tower.Color = style.color
    tower.Parent = worldFolder
    
    -- Core (glowing center)
    local core = Instance.new("Part")
    core.Name = "Core_" .. tostring(node.id)
    core.Shape = Enum.PartType.Ball
    core.Size = Vector3.new(CONFIG.BLOCK_SIZE * 2, CONFIG.BLOCK_SIZE * 2, CONFIG.BLOCK_SIZE * 2)
    core.Position = Vector3.new(pos.x, height / 2, pos.z)
    core.Anchored = true
    core.Material = Enum.Material.Neon
    core.Color = Color3.fromRGB(255, 255, 255)
    core.Transparency = 0.3
    core.Parent = worldFolder
    
    -- Billboard label
    local billboard = Instance.new("BillboardGui")
    billboard.Size = UDim2.new(0, 200, 0, 50)
    billboard.StudsOffset = Vector3.new(0, height / 2 + CONFIG.BLOCK_SIZE * 2, 0)
    billboard.Adornee = tower
    billboard.Parent = tower
    
    local nameLabel = Instance.new("TextLabel")
    nameLabel.Size = UDim2.new(1, 0, 0.6, 0)
    nameLabel.BackgroundTransparency = 1
    nameLabel.Text = node.properties and node.properties.name or ("Node " .. tostring(node.id))
    nameLabel.TextColor3 = style.color
    nameLabel.TextScaled = true
    nameLabel.Font = Enum.Font.Code
    nameLabel.Parent = billboard
    
    -- Metadata label (node_function, receptor, etc.)
    if node.node_function then
        local metaLabel = Instance.new("TextLabel")
        metaLabel.Size = UDim2.new(1, 0, 0.4, 0)
        metaLabel.Position = UDim2.new(0, 0, 0.6, 0)
        metaLabel.BackgroundTransparency = 1
        metaLabel.Text = node.node_function
        metaLabel.TextColor3 = Color3.fromRGB(128, 128, 128)
        metaLabel.TextScaled = true
        metaLabel.Font = Enum.Font.Code
        metaLabel.Parent = billboard
    end
    
    -- Store metadata in attributes (queryable)
    tower:SetAttribute("nodeId", node.id)
    tower:SetAttribute("label", label)
    tower:SetAttribute("receptor", node.receptor or "")
    tower:SetAttribute("mcclelland_stage", node.mcclelland_stage or "")
    tower:SetAttribute("rubicon_phase", node.rubicon_phase or "")
    tower:SetAttribute("qualia_mask", node.qualia_mask or "")
    tower:SetAttribute("exposure_level", exposure)
end

--- Build an edge as a bridge between two nodes
function WorldBuilder.buildEdge(edge: any, startPos: { x: number, z: number }, endPos: { x: number, z: number }): ()
    local phase = edge.phase or "ENABLING"
    local styleKey = "edge_" .. phase
    local style = BLOCK_STYLES[styleKey] or BLOCK_STYLES.edge_ENABLING
    local opacity = edge.opacity or 3
    
    -- Bridge height: visible edges at y=8, hidden at y=-8
    local bridgeY = if opacity <= 1 then -CONFIG.BLOCK_SIZE * 2 else CONFIG.BLOCK_SIZE * 2
    
    -- Calculate bridge geometry
    local dx = endPos.x - startPos.x
    local dz = endPos.z - startPos.z
    local length = math.sqrt(dx * dx + dz * dz)
    local midX = (startPos.x + endPos.x) / 2
    local midZ = (startPos.z + endPos.z) / 2
    local angle = math.atan2(dz, dx)
    
    local bridge = Instance.new("Part")
    bridge.Name = "Edge_" .. tostring(edge.id)
    bridge.Size = Vector3.new(length, CONFIG.BLOCK_SIZE / 2, CONFIG.BLOCK_SIZE)
    bridge.CFrame = CFrame.new(midX, bridgeY, midZ) * CFrame.Angles(0, -angle, 0)
    bridge.Anchored = true
    bridge.Material = style.material
    bridge.Color = style.color
    bridge.Transparency = math.clamp(1 - opacity / 5, 0, 0.9)
    bridge.CanCollide = opacity >= 2 -- can walk on visible bridges
    bridge.Parent = worldFolder
    
    -- Store edge metadata
    bridge:SetAttribute("edgeId", edge.id)
    bridge:SetAttribute("edgeType", edge.type or "")
    bridge:SetAttribute("phase", phase)
    bridge:SetAttribute("opacity", opacity)
    bridge:SetAttribute("motive", edge.motive or "")
    bridge:SetAttribute("leverage_direction", edge.leverage_direction or "")
end

--- Build ground plane
function WorldBuilder.buildGround(minX: number, maxX: number, minZ: number, maxZ: number): ()
    local sizeX = maxX - minX + 40 * CONFIG.BLOCK_SIZE
    local sizeZ = maxZ - minZ + 40 * CONFIG.BLOCK_SIZE
    local ground = Instance.new("Part")
    ground.Name = "Ground"
    ground.Size = Vector3.new(sizeX, CONFIG.BLOCK_SIZE, sizeZ)
    ground.Position = Vector3.new((minX + maxX) / 2, -CONFIG.BLOCK_SIZE / 2, (minZ + maxZ) / 2)
    ground.Anchored = true
    ground.Material = Enum.Material.Slate
    ground.Color = Color3.fromRGB(30, 30, 35)
    ground.Parent = worldFolder
end

--- Full world generation from CypherEnvelope
function WorldBuilder.generate(envelope: any): Vector3
    -- Clear previous world
    worldFolder:ClearAllChildren()
    
    local nodes = envelope.nodes or {}
    local edges = envelope.edges or {}
    
    if #nodes == 0 then
        warn("[MineCast] Empty envelope, no nodes to render")
        return Vector3.new(0, 10, 0)
    end
    
    -- Layout
    local positions = WorldBuilder.forceLayout(nodes, edges)
    
    -- Build nodes
    for _, node in ipairs(nodes) do
        local pos = positions[node.id]
        if pos then
            WorldBuilder.buildNode(node, pos)
        end
    end
    
    -- Build edges
    for _, edge in ipairs(edges) do
        local startPos = positions[edge.start_node]
        local endPos = positions[edge.end_node]
        if startPos and endPos then
            WorldBuilder.buildEdge(edge, startPos, endPos)
        end
    end
    
    -- Ground
    local allX, allZ = {}, {}
    for _, pos in pairs(positions) do
        table.insert(allX, pos.x)
        table.insert(allZ, pos.z)
    end
    local minX = math.min(table.unpack(allX))
    local maxX = math.max(table.unpack(allX))
    local minZ = math.min(table.unpack(allZ))
    local maxZ = math.max(table.unpack(allZ))
    WorldBuilder.buildGround(minX, maxX, minZ, maxZ)
    
    -- Spawn point
    return Vector3.new((minX + maxX) / 2, 30, (minZ + maxZ) / 2)
end

-- ═══════════════════════════════════════════════════════════════
-- Remote Events (Server ↔ Client frame streaming)
-- ═══════════════════════════════════════════════════════════════

local frameEvent = Instance.new("RemoteEvent")
frameEvent.Name = "A2UIFrame"
frameEvent.Parent = ReplicatedStorage

local cypherEvent = Instance.new("RemoteEvent")
cypherEvent.Name = "A2UICypher"
cypherEvent.Parent = ReplicatedStorage

-- Client → Server: receive frames from player input
frameEvent.OnServerEvent:Connect(function(player, hi: number, lo: number)
    local frame = Frame.from(hi, lo)
    -- Forward to Rust backend
    Transport.sendFrame(frame)
end)

-- Server → Client: query command from chat or script
cypherEvent.OnServerEvent:Connect(function(player, query: string)
    local envelope = Transport.cypher(query)
    if envelope then
        local spawn = WorldBuilder.generate(envelope)
        -- Teleport requesting player
        local char = player.Character
        if char then
            local root = char:FindFirstChild("HumanoidRootPart")
            if root then
                (root :: BasePart).CFrame = CFrame.new(spawn)
            end
        end
    end
end)

-- ═══════════════════════════════════════════════════════════════
-- Startup
-- ═══════════════════════════════════════════════════════════════

print("[MineCast] Initializing...")

local handshake = Transport.handshake()
if handshake then
    print("[MineCast] Connected! Databases:", table.concat(handshake.databases or {}, ", "))
else
    warn("[MineCast] Running in offline mode")
end

-- Default world: load aiwar graph
task.spawn(function()
    local envelope = Transport.cypher(
        "MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 200"
    )
    if envelope then
        local spawn = WorldBuilder.generate(envelope)
        print("[MineCast] World generated, spawn at", spawn)
    end
end)

-- Player join handler
Players.PlayerAdded:Connect(function(player)
    print("[MineCast] Player joined:", player.Name)
end)

print("[MineCast] Server ready.")
