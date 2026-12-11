-- Scenario: the folder browser (radio.lua 2.7.0). A station's reply part asks browse {path, id}; the Core lists that
-- folder once per (path, id) (one dir.get, in the reply handler), keeps the one result on the station and sends it in
-- the station's body part while the server asks the same; a success part without it drops it, an {error} part or a
-- 503 keeps it. Subfolders sorted, audio files only (sizes), counts and caps; unsafe paths refused without a dir.get;
-- a missing folder, a one-player station, a station that is not built; Tick / Fast allocate nothing while a listing
-- is held; no file written. Hardening: names cut on a UTF-8 boundary, names that are not UTF-8 skipped and counted, a
-- held listing dropped 30 s after it was made (failing syncs never keep it for good), path segments '.' / '..' refused
-- ('Hits.../' is fine), one folder listing per reply for the Core, a 20,000-entry folder. Run with run_mock.py.
dofile("qsys/test/mock_core.lua")

local fails = 0
local function check(cond, msg) print((cond and "PASS  " or "FAIL  ") .. msg); if not cond then fails = fails + 1 end end
local SETTINGS_FILE, OUTBOX_FILE = "media/_radio/settings.json", "media/_radio/outbox.json"

-- radio.lua's file writes, counted (other: all but the outbox, which an outage keeps on disk until it drains)
local realOpen, writes, other = io.open, 0, 0
io.open = function(path, mode)
  if mode and mode:find("[wa]") then writes, other = writes + 1, other + (path == OUTBOX_FILE and 0 or 1) end
  return realOpen(path, mode)
end

-- the tree under Audio/ (the folders the stations play come from MockCore.dirs as usual)
local LONG = string.rep("n", 850)
local function folder(dirs, files)
  local out = {}
  for _, d in ipairs(dirs) do out[#out + 1] = { name = d, size = 4096, type = "directory" } end
  for _, f in ipairs(files) do out[#out + 1] = { name = f[1], size = f[2], type = "file" } end
  return out
end
local big = { dirs = { "." , ".." }, files = {} }
for i = 1, 350 do big.dirs[#big.dirs + 1] = string.format("d%03d", i) end
for i = 1, 249 do big.files[#big.files + 1] = { string.format("s%03d.mp3", i), i } end
big.files[#big.files + 1] = { "a" .. LONG .. ".wav", 7 }
for i = 1, 10 do big.files[#big.files + 1] = { "readme" .. i .. ".txt", 1 } end
local JP = string.rep("\230\151\165", 300)         -- 300 Japanese characters (日), 900 bytes
local huge = { dirs = {}, files = {} }
for i = 8000, 1, -1 do huge.dirs[#huge.dirs + 1] = string.format("h%05d", i) end
for i = 8000, 1, -1 do huge.files[#huge.files + 1] = { string.format("t%05d.mp3", i), i } end
for i = 1, 4000 do huge.files[#huge.files + 1] = { string.format("x%05d.txt", i), 1 } end
local TREE = {
  ["Jp/"] = folder({ JP, "bad\255dir", "ok" }, { { JP .. ".mp3", 9 }, { "caf\233.mp3", 8 }, { "fine.mp3", 7 } }),
  ["Hits.../"] = folder({ "Vol 1" }, { { "Wait... What.mp3", 5 } }),
  ["Huge/"] = folder(huge.dirs, huge.files),
  [""] = folder({ "Test", "Music", "Big" }, { { "root.mp3", 11 }, { "cover.jpg", 5 } }),
  ["Test/"] = folder({ "Zeta", "Tuning", "alpha", "Imaging" }, { { "notes.txt", 3 }, { "b.MP3", 100 }, { "a.flac", 200 } }),
  ["Big/"] = folder(big.dirs, big.files),
  ["Empty/"] = {},
}

-- the fake server: ask[station] = { path, id } (sent in its reply part while set); bad[station]: its part is { error };
-- seen[station] = the browse of each of its body parts
local ask, bad, seen, outage = {}, {}, {}, false
local function boot()
  for _, f in ipairs({ SETTINGS_FILE, OUTBOX_FILE }) do os.remove(f) end
  local rw, rc = MockCore.stations(1, { ids = { "Main" } })
  local zw, zc = MockCore.zones(1)
  rw[#rw + 1] = zw[1]
  MockCore.setup{ seed = 3, players = rw, dirs = {
    ["Test/Tuning/"] = { { name = "A - One.flac", duration = 60, level = -10 }, { name = "B - Two.flac", duration = 60, level = -10 } },
    ["Test/Imaging/"] = { { name = "ID.flac", duration = 5, level = -10 } } } }
  MockCore.listing = function(rel)
    if rel == "Boom/" then error("disk on fire") end
    return TREE[rel]
  end
  MockCore.serve{
    down = function(req)
      if outage then return 503, "", "" end
      if not utf8.len(req.Data) or req.Data:find("\237[\160-\191]") then return 400, "", "" end      -- Flask cannot decode a body that is not UTF-8
    end,
    sync = function(part)
      local s = seen[part.station] or {}
      seen[part.station], s[#s + 1] = s, part.browse or false
      if bad[part.station] then return { error = "database hiccup" } end
      return { commands = {}, browse = ask[part.station] }
    end,
  }
  MockCore.loadRadio(function(cfg)
    cfg.SERVER_URL, cfg.ANALYZERS = "http://radio-server:5410", {}
    cfg.STATIONS = { rc[1], zc[1], { id = "Bad", players = { "Nowhere_P" }, meters = { 1 } } }
  end)
end
local K_SYNC = 1                               -- K.sync_s: one sync a second
local function last(station) local s = seen[station] or {} return s[#s] end
local function since(station, from)            -- the browse of each body part from index from on
  local out = {}
  for i = from + 1, #(seen[station] or {}) do out[#out + 1] = seen[station][i] end
  return out
end
local function all(list, fn) if #list == 0 then return false end for _, v in ipairs(list) do if not fn(v) then return false end end return true end
local function names(list, field) local o = {} for _, v in ipairs(list or {}) do o[#o + 1] = field and v[field] or v end return table.concat(o, ",") end

-------------------------------------------------------------------------------
boot()
MockCore.run(5)
local Main, Z1, Bad = Radio.byId.Main, Radio.byId.Z1, Radio.byId.Bad
check(Main.built and Z1.built and not Bad.built, "Main and Z1 built, Bad not (its player is missing)")
check(all(since("Main", 0), function(b) return b == false end) and Main.browse == nil, "nothing asked: no browse in the body")
local writesAtStart = writes

do
  print("-- a listing: subfolders sorted, audio files only with sizes, counts, root")
  local gets, n = MockCore.dirGets, #seen.Main
  ask.Main = { path = "Test/", id = "1" }
  MockCore.run(3)
  local b = last("Main")
  check(MockCore.dirGets == gets + 1, string.format("listed once in 3 s of syncs (%d dir.get)", MockCore.dirGets - gets))
  check(b and b.path == "Test/" and b.id == "1" and b.root == "Audio/" and b.error == nil, "path, id and the players' root sent back")
  check(b and names(b.folders) == "Imaging,Tuning,Zeta,alpha", "subfolders sorted (" .. names(b and b.folders) .. ")")
  check(b and names(b.files, "name") == "a.flac,b.MP3" and b.files[1].size == 200 and b.files[2].size == 100 and b.audio == 2,
    "audio files only, sorted, with their sizes (" .. names(b and b.files, "name") .. ")")
  check(b and b.more_folders == false and b.more_files == false, "nothing cut")
  local later = since("Main", n)
  local carried = 0
  for _, x in ipairs(later) do if x and x.id == "1" then carried = carried + 1 end end
  check(carried >= #later - 1 and carried >= 2, string.format("sent in every body part after (%d of %d)", carried, #later))

  print("-- the same (path, id) asked again: not listed again")
  gets = MockCore.dirGets
  MockCore.run(5)
  check(MockCore.dirGets == gets and last("Main").id == "1", "5 s more: no dir.get, still sent")

  print("-- a new id: listed again")
  ask.Main = { path = "Test/", id = "2" }
  MockCore.run(2)
  check(MockCore.dirGets == gets + 1 and last("Main").id == "2", "one dir.get, the new id sent")
end

do
  print("-- a big folder: capped at 300 folders and 200 files, names cut to 800 bytes")
  local gets = MockCore.dirGets
  ask.Main = { path = "Big/", id = 3 }
  MockCore.run(2)
  local b = last("Main")
  check(MockCore.dirGets == gets + 1 and b.id == "3", "a numeric id is taken (as text)")
  check(#b.folders == 300 and b.folders[1] == "d001" and b.more_folders == true, string.format("%d folders (no . or ..), more_folders", #b.folders))
  check(#b.files == 200 and b.audio == 250 and b.more_files == true, string.format("%d files of %d audio, more_files", #b.files, b.audio))
  check(b.files[1].name == ("a" .. LONG):sub(1, 800), "a long name cut to 800 bytes")
end

do
  print("-- Tick and Fast allocate nothing while a listing is held")
  local function allocated(fn, k)
    collectgarbage("collect")
    collectgarbage("stop")
    fn()
    local b = collectgarbage("count")
    for _ = 1, k do fn() end
    local kb = collectgarbage("count") - b
    collectgarbage("restart")
    return kb
  end
  local tickKb = allocated(function() Radio.tick() end, 2000)
  local fastKb = allocated(function() MockCore.clock = MockCore.clock + 0.001; Engine.fast() end, 2000)
  check(Main.browse ~= nil and tickKb == 0 and fastKb == 0,
    string.format("2,000 ticks: %.2f KB, 2,000 fast steps: %.2f KB allocated", tickKb, fastKb))
end

local writesListing = writes
do
  print("-- an {error} part keeps it; so does a 503; either way it is dropped 30 s after it was made, never listed again")
  local gets, held = MockCore.dirGets, Main.browse
  bad.Main = true
  local n = #seen.Main
  MockCore.run(3)
  check(Main.browse == held and all(since("Main", n), function(b) return b and b.id == "3" end), "{error} part: kept and sent again")
  outage = true
  MockCore.run(4)
  outage = false
  check(Main.browse == held, "503: kept")
  MockCore.run(30)                                -- {error} parts all along: still asked, never applied
  n = #seen.Main
  MockCore.run(5)
  bad.Main = nil
  check(Main.browse == nil and all(since("Main", n), function(b) return b == false end),
    "{error} parts for more than 30 s: dropped, the bodies stop carrying it")
  MockCore.run(5)
  check(MockCore.dirGets == gets and Main.browse == nil and last("Main") == false, "asked the same afterwards: never listed again")

  print("-- a listing held through a long 503 outage is dropped too")
  ask.Main = { path = "Test/", id = "5" }
  MockCore.run(2)
  check(Main.browse and Main.browse.id == "5", "listed")
  outage = true
  MockCore.run(35)
  outage = false
  n = #seen.Main
  MockCore.run(40)                                -- the back-off after the outage
  check(#since("Main", n) > 0 and all(since("Main", n), function(b) return b == false end) and Main.browse == nil,
    "after the outage: not sent (older than 30 s), not listed again while the same is asked")
end

do
  print("-- the server stops asking: dropped")
  ask.Main = nil
  MockCore.run(2)
  local n = #seen.Main
  MockCore.run(3)
  check(Main.browse == nil and all(since("Main", n), function(b) return b == false end), "no browse kept or sent")
end

do
  print("-- unsafe paths: refused without a dir.get")
  local gets, id = MockCore.dirGets, 10
  for _, p in ipairs({ "../etc/", "Test/../../x/", "a/../", "./", "a/./b/", "..", "a\\b/", "/abs/", "x\0y/", string.rep("p", 1025) }) do
    id = id + 1
    ask.Main = { path = p, id = tostring(id) }
    MockCore.run(2)
    local b = last("Main")
    check(b and b.id == tostring(id) and b.error == "unsafe path" and b.folders == nil, "refused: " .. p:sub(1, 20):gsub("%z", "\\0"))
  end
  check(MockCore.dirGets == gets, "no dir.get for any of them")
end

do
  print("-- a missing folder, a dir.get that fails, an empty folder")
  ask.Main = { path = "Gone/", id = "20" }
  MockCore.run(2)
  local b = last("Main")
  check(b and b.error == "cannot list Audio/Gone/" and b.root == "Audio/", "missing: " .. tostring(b and b.error))
  ask.Main = { path = "Boom/", id = "21" }
  MockCore.run(2)
  b = last("Main")
  check(b and b.error == "cannot list Audio/Boom/" and not Main.fault, "dir.get raised: an error result, no fault")
  ask.Main = { path = "Empty/", id = "22" }
  MockCore.run(2)
  b = last("Main")
  check(b and b.error == nil and #b.folders == 0 and #b.files == 0 and b.audio == 0, "empty folder: empty lists, audio 0")
  ask.Main = nil
end

do
  print("-- a path over 200 characters (but within 1,024 bytes) and a folder named 'Hits...' are not unsafe")
  local deep = string.rep("\195\169", 150) .. "/"        -- 150 x é: 301 bytes, the server allows 200 characters
  ask.Main = { path = deep, id = "23" }
  MockCore.run(2)
  local b = last("Main")
  check(b and b.error == "cannot list Audio/" .. deep, "301 bytes of path: asked of dir.get (" .. tostring(b and b.error):sub(1, 18) .. "...)")
  ask.Main = { path = "Hits.../", id = "24" }
  MockCore.run(2)
  b = last("Main")
  check(b and b.error == nil and names(b.folders) == "Vol 1" and names(b.files, "name") == "Wait... What.mp3", "Hits.../ listed")
end

do
  print("-- UTF-8: long names cut on a character boundary, names that are not UTF-8 skipped and counted")
  ask.Main = { path = "Jp/", id = "25" }
  local n = #seen.Main
  MockCore.run(3)
  local b = last("Main")
  check(b and b.error == nil and #since("Main", n) >= 2, "listed, and the bodies after it reached the server (UTF-8: no 400)")
  local cut = JP:sub(1, 798)                     -- 266 characters
  check(b and b.folders[2] == cut and utf8.len(b.folders[2]) == 266 and names(b.folders) == "ok," .. cut,
    string.format("a 900-byte folder name cut to %d bytes, valid UTF-8", b and b.folders[2] and #b.folders[2] or -1))
  check(b and b.files[2].name == cut and utf8.len(b.files[2].name) == 266 and b.files[2].size == 9 and b.files[1].name == "fine.mp3",
    "a 904-byte file name cut on a boundary, valid UTF-8")
  check(b and b.skipped == 2 and #b.files == 2 and b.audio == 2, "the folder and the file that are not UTF-8: skipped = " .. tostring(b and b.skipped))
  check(Server.fails == 0, "every sync answered")
end

do
  print("-- a 20,000-entry folder: capped, sorted, quickly")
  local c0 = os.clock()
  local b = Main:listFolder("Huge/", "x")
  local took = os.clock() - c0
  check(#b.folders == 300 and b.folders[1] == "h00001" and b.folders[300] == "h00300" and b.more_folders == true,
    "300 folders, sorted, more_folders")
  check(#b.files == 200 and b.files[1].name == "t00001.mp3" and b.files[1].size == 1 and b.files[200].name == "t00200.mp3"
    and b.audio == 8000 and b.more_files == true, string.format("200 files of %d audio, sorted, sizes kept", b.audio))
  check(took < 0.5, string.format("listed in %.0f ms", took * 1000))
  ask.Main = nil
  MockCore.run(2)
end

do
  print("-- two stations ask in the same reply: one folder listing per reply, the other waits for the next")
  local gets, n = MockCore.dirGets, #seen.Main
  ask.Main, ask.Z1 = { path = "Test/", id = "50" }, { path = "", id = "51" }
  MockCore.run(4)
  check(MockCore.dirGets == gets + 2 and Main.browse.id == "50" and Z1.browse.id == "51", "both listed, once each")
  check(Z1.browseAt - Main.browseAt >= K_SYNC - 0.01, string.format("Z1 a reply later (%.2f s)", Z1.browseAt - Main.browseAt))
  ask.Main, ask.Z1 = nil, nil
  MockCore.run(2)
end

do
  print("-- a one-player station browses its root")
  ask.Z1 = { path = "", id = "30" }
  MockCore.run(2)
  local b = last("Z1")
  check(b and b.path == "" and b.root == "Audio/" and names(b.folders) == "Big,Music,Test" and names(b.files, "name") == "root.mp3"
    and b.files[1].size == 11, "Z1: the root's folders and audio files")
  check(last("Main") == false, "Main is not sent Z1's listing")
  ask.Z1 = nil
end

do
  print("-- a station that is not built")
  local gets = MockCore.dirGets
  ask.Bad = { path = "Test/", id = "40" }
  MockCore.run(2)
  local b = last("Bad")
  check(b and b.path == "Test/" and b.id == "40" and b.error == "station not built" and b.folders == nil and MockCore.dirGets == gets,
    "an error result, no dir.get: " .. tostring(b and b.error))
  ask.Bad = nil
end

check(writesListing == writesAtStart and other == 0, string.format(
  "no file written while browsing (%d writes before the {error} part and the outage, %d but the outbox in all)", writesListing - writesAtStart, other))

print(fails == 0 and "ALL CHECKS PASSED" or (fails .. " CHECK(S) FAILED"))
