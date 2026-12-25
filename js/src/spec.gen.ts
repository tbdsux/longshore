// Generated from spec/ by spec/sync.mjs. Do not edit.
export const queries = {
  "insert": "insert into longshore_uploads\n  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)\nvalues\n  ($1::text::uuid, $2::text, $3::text, $4::text, $5::text::jsonb, $6::text, $7::bigint, $8::text, $9::text)",
  "get": "select id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,\n       multipart_id, parts::text, status, result::text, failure_reason\nfrom longshore_uploads\nwhere id = $1::text::uuid",
  "delete": "delete from longshore_uploads where id = $1::text::uuid",
  "lock": "update longshore_uploads\nset lock_token = $2::text::uuid, lock_expires_at = now() + interval '15 seconds',\n    release_requested = false, updated_at = now()\nwhere id = $1::text::uuid and status = 'uploading'\n  and (lock_token is null or lock_expires_at < now())\nreturning id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,\n          multipart_id, parts::text, status, result::text, failure_reason",
  "lock_stale": "update longshore_uploads\nset lock_token = $1::text::uuid, lock_expires_at = now() + interval '15 seconds', release_requested = false\nwhere id = (\n  select id from longshore_uploads\n  where status = 'uploading' and id > $2::text::uuid\n    and (lock_token is null or lock_expires_at < now())\n    and updated_at < now() - interval '1 second' *\n      case when stored_bytes = size then least(60, $3::double precision) else $3::double precision end\n  order by id\n  limit 1\n  for update skip locked\n)\nreturning id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,\n          multipart_id, parts::text, status, result::text, failure_reason",
  "request_release": "update longshore_uploads set release_requested = true\nwhere id = $1::text::uuid and lock_token is not null",
  "renew": "update longshore_uploads set lock_expires_at = now() + interval '15 seconds'\nwhere id = $1::text::uuid and lock_token = $2::text::uuid\nreturning release_requested",
  "save_part": "update longshore_uploads\nset stored_bytes = $3::bigint, parts = parts || $4::text::jsonb, updated_at = now()\nwhere id = $1::text::uuid and lock_token = $2::text::uuid\nreturning id::text",
  "mark_stored": "update longshore_uploads\nset status = 'stored', result = $3::text::jsonb,\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()\nwhere id = $1::text::uuid and lock_token = $2::text::uuid\nreturning id::text",
  "mark_failed": "update longshore_uploads\nset status = 'failed', failure_reason = $3::text,\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()\nwhere id = $1::text::uuid and lock_token = $2::text::uuid\nreturning id::text",
  "mark_expired": "update longshore_uploads\nset status = 'failed', failure_reason = 'expired',\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()\nwhere id = $1::text::uuid and lock_token = $2::text::uuid\n  and updated_at < now() - interval '1 second' * $3::double precision\nreturning id::text",
  "unlock": "update longshore_uploads\nset lock_token = null, lock_expires_at = null, release_requested = false\nwhere id = $1::text::uuid and lock_token = $2::text::uuid"
};

export const mysqlQueries: Record<string, string> = {
  "insert": "insert into longshore_uploads\n  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)\nvalues\n  ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
  "get_row": "select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,\n       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason\nfrom longshore_uploads\nwhere id = $1",
  "delete": "delete from longshore_uploads where id = $1",
  "lock": "update longshore_uploads\nset lock_token = $2, lock_expires_at = utc_timestamp(3) + interval 15 second,\n    release_requested = false, updated_at = utc_timestamp(3)\nwhere id = $1 and status = 'uploading'\n  and (lock_token is null or lock_expires_at < utc_timestamp(3))",
  "lock_row": "select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,\n       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason\nfrom longshore_uploads\nwhere id = $1 and lock_token = $2",
  "lock_stale": "update longshore_uploads\njoin (\n  select id from longshore_uploads force index (longshore_uploads_unfinished)\n  where status = 'uploading' and id > $2\n    and (lock_token is null or lock_expires_at < utc_timestamp(3))\n    and updated_at < utc_timestamp(3) - interval if(stored_bytes = size, least(60, $3), $3) second\n  order by id\n  limit 1\n  for update skip locked\n) as next using (id)\nset lock_token = $1, lock_expires_at = utc_timestamp(3) + interval 15 second, release_requested = false",
  "lock_stale_row": "select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,\n       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason\nfrom longshore_uploads force index (longshore_uploads_unfinished)\nwhere status = 'uploading' and id > $2 and lock_token = $1\norder by id\nlimit 1",
  "request_release": "update longshore_uploads set release_requested = true\nwhere id = $1 and lock_token is not null",
  "renew": "update longshore_uploads\nset lock_expires_at = greatest(utc_timestamp(3) + interval 15 second, lock_expires_at + interval 1000 microsecond)\nwhere id = $1 and lock_token = $2",
  "renew_row": "select release_requested from longshore_uploads where id = $1 and lock_token = $2",
  "save_part": "update longshore_uploads\nset stored_bytes = $3, parts = json_merge_preserve(parts, $4), updated_at = utc_timestamp(3)\nwhere id = $1 and lock_token = $2",
  "mark_stored": "update longshore_uploads\nset status = 'stored', result = $3,\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)\nwhere id = $1 and lock_token = $2",
  "mark_failed": "update longshore_uploads\nset status = 'failed', failure_reason = $3,\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)\nwhere id = $1 and lock_token = $2",
  "mark_expired": "update longshore_uploads\nset status = 'failed', failure_reason = 'expired',\n    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)\nwhere id = $1 and lock_token = $2 and updated_at < utc_timestamp(3) - interval $3 second",
  "unlock": "update longshore_uploads\nset lock_token = null, lock_expires_at = null, release_requested = false\nwhere id = $1 and lock_token = $2"
};

export const sqliteQueries: Record<string, string> = {
  "insert": "insert into longshore_uploads\n  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)\nvalues\n  ($1, $2, $3, $4, $5, $6, $7, $8, $9)\nreturning id",
  "get": "select id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,\n       multipart_id, parts, status, result, failure_reason\nfrom longshore_uploads\nwhere id = $1",
  "delete": "delete from longshore_uploads where id = $1 returning id",
  "lock": "update longshore_uploads\nset lock_token = $2, lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds'),\n    release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')\nwhere id = $1 and status = 'uploading'\n  and (lock_token is null or lock_expires_at < strftime('%Y-%m-%d %H:%M:%f', 'now'))\nreturning id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,\n          multipart_id, parts, status, result, failure_reason",
  "lock_stale": "update longshore_uploads\nset lock_token = $1, lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds'), release_requested = 0\nwhere id = (\n  select id from longshore_uploads\n  where status = 'uploading' and id > $2\n    and (lock_token is null or lock_expires_at < strftime('%Y-%m-%d %H:%M:%f', 'now'))\n    and updated_at < strftime('%Y-%m-%d %H:%M:%f', 'now',\n      '-' || case when stored_bytes = size then min(60, $3) else $3 end || ' seconds')\n  order by id\n  limit 1\n)\nreturning id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,\n          multipart_id, parts, status, result, failure_reason",
  "request_release": "update longshore_uploads set release_requested = 1\nwhere id = $1 and lock_token is not null\nreturning id",
  "renew": "update longshore_uploads set lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds')\nwhere id = $1 and lock_token = $2\nreturning release_requested",
  "save_part": "update longshore_uploads\nset stored_bytes = $3, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),\n    parts = case parts when '[]' then $4 else substr(parts, 1, length(parts) - 1) || ',' || substr($4, 2) end\nwhere id = $1 and lock_token = $2\nreturning id",
  "mark_stored": "update longshore_uploads\nset status = 'stored', result = $3,\n    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')\nwhere id = $1 and lock_token = $2\nreturning id",
  "mark_failed": "update longshore_uploads\nset status = 'failed', failure_reason = $3,\n    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')\nwhere id = $1 and lock_token = $2\nreturning id",
  "mark_expired": "update longshore_uploads\nset status = 'failed', failure_reason = 'expired',\n    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')\nwhere id = $1 and lock_token = $2\n  and updated_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-' || $3 || ' seconds')\nreturning id",
  "unlock": "update longshore_uploads\nset lock_token = null, lock_expires_at = null, release_requested = 0\nwhere id = $1 and lock_token = $2\nreturning id"
};

interface Operation {
  filter: object;
  update?: object;
  upsert?: boolean;
  delete?: boolean;
  sort?: object;
  columns?: string[];
}

export const mongodbOperations: Record<string, Operation> = {
  "insert": {
    "filter": { "_id": "$1" },
    "update": {
      "$setOnInsert": {
        "route": "$2",
        "object_key": "$3",
        "owner": "$4",
        "input": "$5",
        "content_type": "$6",
        "size": "$7",
        "multipart_id": "$8",
        "file_name": "$9",
        "stored_bytes": 0,
        "parts": "[]",
        "status": "uploading",
        "result": null,
        "failure_reason": null,
        "lock_token": null,
        "lock_expires_at": null,
        "release_requested": false
      },
      "$currentDate": { "created_at": true, "updated_at": true }
    },
    "upsert": true
  },
  "get": {
    "filter": { "_id": "$1" },
    "columns": ["_id", "route", "object_key", "owner", "input", "file_name", "content_type", "size", "stored_bytes", "multipart_id", "parts", "status", "result", "failure_reason"]
  },
  "delete": {
    "filter": { "_id": "$1" },
    "delete": true
  },
  "lock": {
    "filter": {
      "_id": "$1",
      "status": "uploading",
      "$or": [{ "lock_token": null }, { "$expr": { "$lt": ["$lock_expires_at", "$$NOW"] } }]
    },
    "update": [
      { "$set": { "lock_token": "$2", "lock_expires_at": { "$add": ["$$NOW", 15000] }, "release_requested": false, "updated_at": "$$NOW" } }
    ],
    "columns": ["_id", "route", "object_key", "owner", "input", "file_name", "content_type", "size", "stored_bytes", "multipart_id", "parts", "status", "result", "failure_reason"]
  },
  "lock_stale": {
    "filter": {
      "status": "uploading",
      "_id": { "$gt": "$2" },
      "$or": [{ "lock_token": null }, { "$expr": { "$lt": ["$lock_expires_at", "$$NOW"] } }],
      "$expr": {
        "$lt": [
          "$updated_at",
          { "$subtract": ["$$NOW", { "$multiply": [1000, { "$cond": [{ "$eq": ["$stored_bytes", "$size"] }, { "$min": [60, "$3"] }, "$3"] }] }] }
        ]
      }
    },
    "update": [{ "$set": { "lock_token": "$1", "lock_expires_at": { "$add": ["$$NOW", 15000] }, "release_requested": false } }],
    "sort": { "_id": 1 },
    "columns": ["_id", "route", "object_key", "owner", "input", "file_name", "content_type", "size", "stored_bytes", "multipart_id", "parts", "status", "result", "failure_reason"]
  },
  "request_release": {
    "filter": { "_id": "$1", "lock_token": { "$ne": null } },
    "update": { "$set": { "release_requested": true } }
  },
  "renew": {
    "filter": { "_id": "$1", "lock_token": "$2" },
    "update": [{ "$set": { "lock_expires_at": { "$add": ["$$NOW", 15000] } } }],
    "columns": ["release_requested"]
  },
  "save_part": {
    "filter": { "_id": "$1", "lock_token": "$2" },
    "update": [
      {
        "$set": {
          "stored_bytes": "$3",
          "parts": {
            "$cond": [
              { "$eq": ["$parts", "[]"] },
              { "$literal": "$4" },
              {
                "$concat": [
                  { "$substrBytes": ["$parts", 0, { "$subtract": [{ "$strLenBytes": "$parts" }, 1] }] },
                  ",",
                  { "$substrBytes": [{ "$literal": "$4" }, 1, -1] }
                ]
              }
            ]
          },
          "updated_at": "$$NOW"
        }
      }
    ]
  },
  "mark_stored": {
    "filter": { "_id": "$1", "lock_token": "$2" },
    "update": {
      "$set": { "status": "stored", "result": "$3", "lock_token": null, "lock_expires_at": null, "release_requested": false },
      "$currentDate": { "updated_at": true }
    }
  },
  "mark_failed": {
    "filter": { "_id": "$1", "lock_token": "$2" },
    "update": {
      "$set": { "status": "failed", "failure_reason": "$3", "lock_token": null, "lock_expires_at": null, "release_requested": false },
      "$currentDate": { "updated_at": true }
    }
  },
  "mark_expired": {
    "filter": {
      "_id": "$1",
      "lock_token": "$2",
      "$expr": { "$lt": ["$updated_at", { "$subtract": ["$$NOW", { "$multiply": [1000, "$3"] }] }] }
    },
    "update": {
      "$set": { "status": "failed", "failure_reason": "expired", "lock_token": null, "lock_expires_at": null, "release_requested": false },
      "$currentDate": { "updated_at": true }
    }
  },
  "unlock": {
    "filter": { "_id": "$1", "lock_token": "$2" },
    "update": { "$set": { "lock_token": null, "lock_expires_at": null, "release_requested": false } }
  }
};

export const redisScript = "-- Every state change Longshore makes in Redis or Valkey, shared by all servers. A script runs as one atomic step.\n--\n-- ARGV[1] is the name of a query in queries.sql, and the rest are that query's parameters. The answer is the row that the\n-- query returns, as a list of its columns, or nothing.\n-- KEYS[1] is `{longshore}:upload:<id>`, a hash with the columns of schema.sql, except that each part has its own field.\n-- KEYS[2] is `{longshore}:unfinished`, a sorted set with the ID of every upload that hasn't ended.\n-- The braces keep all keys in one slot, which Redis Cluster needs.\n--\n-- Two steps are different, because a script must declare its keys:\n-- `unfinished` returns up to 100 IDs after ARGV[2] from the sorted set in KEYS[1].\n-- `lock_stale` looks at the uploads in KEYS. The server calls both in turns until it has a row or there are no more IDs.\n--\n-- Drivers send a command again if its answer was lost. The same token can therefore take a lock twice, and a part that is\n-- saved twice replaces itself.\n\nlocal time = redis.call(\"TIME\")\nlocal now = time[1] * 1000 + math.floor(time[2] / 1000)\nlocal operation, upload = ARGV[1], KEYS[1]\n\nlocal columns = {\n  \"id\", \"route\", \"object_key\", \"owner\", \"input\", \"file_name\", \"content_type\", \"size\", \"stored_bytes\",\n  \"multipart_id\", \"parts\", \"status\", \"result\", \"failure_reason\",\n}\n\nlocal function read(key)\n  local fields = redis.call(\"HGETALL\", key)\n\n  if #fields == 0 then return nil end\n\n  local values, parts, row = {}, {}, {}\n\n  for i = 1, #fields, 2 do\n    local number = string.match(fields[i], \"^part:(%d+)$\")\n\n    if number then parts[tonumber(number)] = fields[i + 1] else values[fields[i]] = fields[i + 1] end\n  end\n\n  values.parts = \"[\" .. table.concat(parts, \",\") .. \"]\"\n\n  -- A nil would end the list, and false is sent as null.\n  for i, column in ipairs(columns) do row[i] = values[column] or false end\n\n  return row\nend\n\nlocal function take(key, token)\n  local status, holder, expires = unpack(redis.call(\"HMGET\", key, \"status\", \"lock_token\", \"lock_expires_at\"))\n\n  if status ~= \"uploading\" or (holder and holder ~= token and tonumber(expires) >= now) then return false end\n\n  redis.call(\"HSET\", key, \"lock_token\", token, \"lock_expires_at\", now + 15000, \"release_requested\", 0)\n\n  return true\nend\n\nif operation == \"insert\" then\n  redis.call(\"HSET\", upload, \"id\", ARGV[2], \"route\", ARGV[3], \"object_key\", ARGV[4], \"owner\", ARGV[5], \"input\", ARGV[6],\n    \"content_type\", ARGV[7], \"size\", ARGV[8], \"multipart_id\", ARGV[9], \"stored_bytes\", 0, \"status\", \"uploading\", \"updated_at\", now)\n\n  -- The server leaves out the last parameter if the file has no name.\n  if ARGV[10] then redis.call(\"HSET\", upload, \"file_name\", ARGV[10]) end\n\n  redis.call(\"ZADD\", KEYS[2], 0, ARGV[2])\n\n  return nil\nend\n\nif operation == \"get\" then return read(upload) end\n\nif operation == \"delete\" then\n  redis.call(\"DEL\", upload)\n  redis.call(\"ZREM\", KEYS[2], ARGV[2])\n\n  return nil\nend\n\nif operation == \"lock\" then\n  if not take(upload, ARGV[3]) then return nil end\n\n  redis.call(\"HSET\", upload, \"updated_at\", now)\n\n  return read(upload)\nend\n\nif operation == \"unfinished\" then return redis.call(\"ZRANGE\", upload, \"(\" .. ARGV[2], \"+\", \"BYLEX\", \"LIMIT\", 0, 100) end\n\nif operation == \"lock_stale\" then\n  for _, key in ipairs(KEYS) do\n    local stored, size, updated = unpack(redis.call(\"HMGET\", key, \"stored_bytes\", \"size\", \"updated_at\"))\n    local age = tonumber(ARGV[4])\n\n    if stored == size then age = math.min(60, age) end\n\n    if updated and tonumber(updated) < now - age * 1000 and take(key, ARGV[2]) then return read(key) end\n  end\n\n  return nil\nend\n\nif operation == \"request_release\" then\n  if redis.call(\"HEXISTS\", upload, \"lock_token\") == 1 then redis.call(\"HSET\", upload, \"release_requested\", 1) end\n\n  return nil\nend\n\n-- The steps below only work while the token still holds the lock. No row means the lock was lost.\nif redis.call(\"HGET\", upload, \"lock_token\") ~= ARGV[3] then return nil end\n\nif operation == \"renew\" then\n  redis.call(\"HSET\", upload, \"lock_expires_at\", now + 15000)\n\n  return { tonumber(redis.call(\"HGET\", upload, \"release_requested\")) }\nend\n\nif operation == \"save_part\" then\n  -- ARGV[5] is a JSON array with one part.\n  local number = cjson.decode(ARGV[5])[1].number\n  redis.call(\"HSET\", upload, \"stored_bytes\", ARGV[4], \"part:\" .. number, string.sub(ARGV[5], 2, -2), \"updated_at\", now)\n\n  return { ARGV[2] }\nend\n\nif operation == \"mark_expired\" and tonumber(redis.call(\"HGET\", upload, \"updated_at\")) >= now - tonumber(ARGV[4]) * 1000 then\n  return nil\nend\n\nredis.call(\"HDEL\", upload, \"lock_token\", \"lock_expires_at\", \"release_requested\")\n\nif operation == \"unlock\" then return nil end\n\nif operation == \"mark_stored\" then\n  redis.call(\"HSET\", upload, \"status\", \"stored\", \"result\", ARGV[4], \"updated_at\", now)\nelse -- mark_failed and mark_expired\n  local reason = operation == \"mark_expired\" and \"expired\" or ARGV[4]\n  redis.call(\"HSET\", upload, \"status\", \"failed\", \"failure_reason\", reason, \"updated_at\", now)\nend\n\nredis.call(\"ZREM\", KEYS[2], ARGV[2])\n-- Ended uploads leave after a day. By then no client is still asking for the result.\nredis.call(\"EXPIRE\", upload, 86400)\n\nreturn { ARGV[2] }\n";

export const signatures: { types: string[]; match: { offset?: number; within?: number; hex: string }[]; weak?: boolean }[] = [
  {"types": ["image/jpeg", "image/jpg"], "match": [{"offset": 0, "hex": "ffd8ff"}]},
  {"types": ["image/png"], "match": [{"offset": 0, "hex": "89504e470d0a1a0a"}]},
  {"types": ["image/gif"], "match": [{"offset": 0, "hex": "47494638"}]},
  {"types": ["image/webp"], "match": [{"offset": 0, "hex": "52494646"}, {"offset": 8, "hex": "57454250"}]},
  {"types": ["image/tiff"], "match": [{"offset": 0, "hex": "49492a00"}]},
  {"types": ["image/tiff"], "match": [{"offset": 0, "hex": "4d4d002a"}]},
  {"types": ["image/bmp", "image/x-ms-bmp"], "match": [{"offset": 0, "hex": "424d"}, {"offset": 6, "hex": "00000000"}]},
  {"types": ["image/avif"], "match": [{"offset": 4, "hex": "6674797061766966"}]},
  {"types": ["image/avif"], "match": [{"offset": 4, "hex": "6674797061766973"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "6674797068656963"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "6674797068656978"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "667479706865696d"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "6674797068656973"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "6674797068657663"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "6674797068657678"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "667479706d696631"}]},
  {"types": ["image/heic", "image/heif"], "match": [{"offset": 4, "hex": "667479706d736631"}]},
  {"types": ["application/pdf"], "match": [{"offset": 0, "hex": "255044462d"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"within": 4096, "hex": "00776f72642f"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"within": 4096, "hex": "00786c2f"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"within": 4096, "hex": "007070742f"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5b436f6e74656e745f54797065735d2e786d6c"}, {"within": 1048576, "hex": "776f72642f646f63756d656e74"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5f72656c732f"}, {"within": 1048576, "hex": "776f72642f646f63756d656e74"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "646f6350726f70732f"}, {"within": 1048576, "hex": "776f72642f646f63756d656e74"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5b436f6e74656e745f54797065735d2e786d6c"}, {"within": 1048576, "hex": "7070742f70726573656e746174696f6e"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5f72656c732f"}, {"within": 1048576, "hex": "7070742f70726573656e746174696f6e"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "646f6350726f70732f"}, {"within": 1048576, "hex": "7070742f70726573656e746174696f6e"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5b436f6e74656e745f54797065735d2e786d6c"}, {"within": 1048576, "hex": "786c2f776f726b626f6f6b"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "5f72656c732f"}, {"within": 1048576, "hex": "786c2f776f726b626f6f6b"}]},
  {"types": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "646f6350726f70732f"}, {"within": 1048576, "hex": "786c2f776f726b626f6f6b"}]},
  {"types": ["application/epub+zip"], "match": [{"offset": 0, "hex": "504b0304"}, {"offset": 30, "hex": "6d696d65747970656170706c69636174696f6e2f657075622b7a6970"}]},
  {"types": ["application/zip", "application/x-zip-compressed"], "match": [{"offset": 0, "hex": "504b0304"}]},
  {"types": ["application/gzip", "application/x-gzip"], "match": [{"offset": 0, "hex": "1f8b08"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "494433"}], "weak": true},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "fffb"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "fffa"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "fff3"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "fff2"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "ffe3"}]},
  {"types": ["audio/mpeg", "audio/mp3"], "match": [{"offset": 0, "hex": "ffe2"}]},
  {"types": ["audio/aac", "audio/x-aac"], "match": [{"offset": 0, "hex": "fff1"}]},
  {"types": ["audio/aac", "audio/x-aac"], "match": [{"offset": 0, "hex": "fff9"}]},
  {"types": ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"], "match": [{"offset": 0, "hex": "52494646"}, {"offset": 8, "hex": "57415645"}]},
  {"types": ["audio/flac", "audio/x-flac"], "match": [{"offset": 0, "hex": "664c6143"}]},
  {"types": ["audio/ogg", "video/ogg", "application/ogg"], "match": [{"offset": 0, "hex": "4f676753"}]},
  {"types": ["video/x-msvideo", "video/avi"], "match": [{"offset": 0, "hex": "52494646"}, {"offset": 8, "hex": "41564920"}]},
  {"types": ["video/webm", "audio/webm"], "match": [{"offset": 0, "hex": "1a45dfa3"}, {"within": 64, "hex": "7765626d"}]},
  {"types": ["video/x-matroska", "video/matroska", "audio/x-matroska", "audio/matroska"], "match": [{"offset": 0, "hex": "1a45dfa3"}]},
  {"types": ["audio/mp4", "audio/x-m4a", "audio/m4a"], "match": [{"offset": 4, "hex": "667479704d344120"}]},
  {"types": ["video/3gpp"], "match": [{"offset": 4, "hex": "66747970336770"}]},
  {"types": ["video/3gpp2"], "match": [{"offset": 4, "hex": "66747970336732"}]},
  {"types": ["video/quicktime"], "match": [{"offset": 4, "hex": "6674797071742020"}]},
  {"types": ["video/mp4", "video/x-m4v", "audio/mp4", "audio/x-m4a"], "match": [{"offset": 4, "hex": "66747970"}], "weak": true},
  {"types": ["video/quicktime"], "match": [{"offset": 0, "hex": "00"}, {"offset": 4, "hex": "6d6f6f76"}]},
  {"types": ["video/quicktime"], "match": [{"offset": 4, "hex": "6d646174"}], "weak": true},
  {"types": ["video/quicktime"], "match": [{"offset": 0, "hex": "0000000877696465"}]},
  {"types": ["video/quicktime"], "match": [{"offset": 0, "hex": "00"}, {"offset": 4, "hex": "66726565"}]},
  {"types": ["video/quicktime"], "match": [{"offset": 0, "hex": "00"}, {"offset": 4, "hex": "736b6970"}]},
  {"types": ["video/mpeg"], "match": [{"offset": 0, "hex": "000001ba"}]},
  {"types": ["video/mpeg"], "match": [{"offset": 0, "hex": "000001b3"}]},
  {"types": ["image/x-icon", "image/vnd.microsoft.icon"], "match": [{"offset": 0, "hex": "00000100"}]}
];
