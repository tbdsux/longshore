-- Every state change Longshore makes in Redis or Valkey, shared by all servers. A script runs as one atomic step.
--
-- ARGV[1] is the name of a query in queries.sql, and the rest are that query's parameters. The answer is the row that the
-- query returns, as a list of its columns, or nothing.
-- KEYS[1] is `{longshore}:upload:<id>`, a hash with the columns of schema.sql, except that each part has its own field.
-- KEYS[2] is `{longshore}:unfinished`, a sorted set with the ID of every upload that hasn't ended.
-- The braces keep all keys in one slot, which Redis Cluster needs.
--
-- Two steps are different, because a script must declare its keys:
-- `unfinished` returns up to 100 IDs after ARGV[2] from the sorted set in KEYS[1].
-- `lock_stale` looks at the uploads in KEYS. The server calls both in turns until it has a row or there are no more IDs.
--
-- Drivers send a command again if its answer was lost. The same token can therefore take a lock twice, and a part that is
-- saved twice replaces itself.

local time = redis.call("TIME")
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local operation, upload = ARGV[1], KEYS[1]

local columns = {
  "id", "route", "object_key", "owner", "input", "file_name", "content_type", "size", "stored_bytes",
  "multipart_id", "parts", "status", "result", "failure_reason",
}

local function read(key)
  local fields = redis.call("HGETALL", key)

  if #fields == 0 then return nil end

  local values, parts, row = {}, {}, {}

  for i = 1, #fields, 2 do
    local number = string.match(fields[i], "^part:(%d+)$")

    if number then parts[tonumber(number)] = fields[i + 1] else values[fields[i]] = fields[i + 1] end
  end

  values.parts = "[" .. table.concat(parts, ",") .. "]"

  -- A nil would end the list, and false is sent as null.
  for i, column in ipairs(columns) do row[i] = values[column] or false end

  return row
end

local function take(key, token)
  local status, holder, expires = unpack(redis.call("HMGET", key, "status", "lock_token", "lock_expires_at"))

  if status ~= "uploading" or (holder and holder ~= token and tonumber(expires) >= now) then return false end

  redis.call("HSET", key, "lock_token", token, "lock_expires_at", now + 15000, "release_requested", 0)

  return true
end

if operation == "insert" then
  redis.call("HSET", upload, "id", ARGV[2], "route", ARGV[3], "object_key", ARGV[4], "owner", ARGV[5], "input", ARGV[6],
    "content_type", ARGV[7], "size", ARGV[8], "multipart_id", ARGV[9], "stored_bytes", 0, "status", "uploading", "updated_at", now)

  -- The server leaves out the last parameter if the file has no name.
  if ARGV[10] then redis.call("HSET", upload, "file_name", ARGV[10]) end

  redis.call("ZADD", KEYS[2], 0, ARGV[2])

  return nil
end

if operation == "get" then return read(upload) end

if operation == "delete" then
  redis.call("DEL", upload)
  redis.call("ZREM", KEYS[2], ARGV[2])

  return nil
end

if operation == "lock" then
  if not take(upload, ARGV[3]) then return nil end

  redis.call("HSET", upload, "updated_at", now)

  return read(upload)
end

if operation == "unfinished" then return redis.call("ZRANGE", upload, "(" .. ARGV[2], "+", "BYLEX", "LIMIT", 0, 100) end

if operation == "lock_stale" then
  for _, key in ipairs(KEYS) do
    local stored, size, updated = unpack(redis.call("HMGET", key, "stored_bytes", "size", "updated_at"))
    local age = tonumber(ARGV[4])

    if stored == size then age = math.min(60, age) end

    if updated and tonumber(updated) < now - age * 1000 and take(key, ARGV[2]) then return read(key) end
  end

  return nil
end

if operation == "request_release" then
  if redis.call("HEXISTS", upload, "lock_token") == 1 then redis.call("HSET", upload, "release_requested", 1) end

  return nil
end

-- The steps below only work while the token still holds the lock. No row means the lock was lost.
if redis.call("HGET", upload, "lock_token") ~= ARGV[3] then return nil end

if operation == "renew" then
  redis.call("HSET", upload, "lock_expires_at", now + 15000)

  return { tonumber(redis.call("HGET", upload, "release_requested")) }
end

if operation == "save_part" then
  -- ARGV[5] is a JSON array with one part.
  local number = cjson.decode(ARGV[5])[1].number
  redis.call("HSET", upload, "stored_bytes", ARGV[4], "part:" .. number, string.sub(ARGV[5], 2, -2), "updated_at", now)

  return { ARGV[2] }
end

if operation == "mark_expired" and tonumber(redis.call("HGET", upload, "updated_at")) >= now - tonumber(ARGV[4]) * 1000 then
  return nil
end

redis.call("HDEL", upload, "lock_token", "lock_expires_at", "release_requested")

if operation == "unlock" then return nil end

if operation == "mark_stored" then
  redis.call("HSET", upload, "status", "stored", "result", ARGV[4], "updated_at", now)
else -- mark_failed and mark_expired
  local reason = operation == "mark_expired" and "expired" or ARGV[4]
  redis.call("HSET", upload, "status", "failed", "failure_reason", reason, "updated_at", now)
end

redis.call("ZREM", KEYS[2], ARGV[2])
-- Ended uploads leave after a day. By then no client is still asking for the result.
redis.call("EXPIRE", upload, 86400)

return { ARGV[2] }
