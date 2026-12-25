-- Every state change Longshore makes, shared by all servers. This file is for Postgres. queries.mysql.sql,
-- queries.sqlite.sql, mongodb.json and redis.lua do the same in the other databases, with the same names, parameters and
-- columns, so change them all together.
-- Parameters are cast from text, so each driver binds plain strings and numbers.
-- Queries that return an upload return the same columns in the same order.

-- $9 is null if the file has no name.
-- name: insert
insert into longshore_uploads
  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)
values
  ($1::text::uuid, $2::text, $3::text, $4::text, $5::text::jsonb, $6::text, $7::bigint, $8::text, $9::text);

-- name: get
select id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,
       multipart_id, parts::text, status, result::text, failure_reason
from longshore_uploads
where id = $1::text::uuid;

-- name: delete
delete from longshore_uploads where id = $1::text::uuid;

-- name: lock
update longshore_uploads
set lock_token = $2::text::uuid, lock_expires_at = now() + interval '15 seconds',
    release_requested = false, updated_at = now()
where id = $1::text::uuid and status = 'uploading'
  and (lock_token is null or lock_expires_at < now())
returning id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,
          multipart_id, parts::text, status, result::text, failure_reason;

-- Takes the next upload after $2 that cleanup should finish or expire. $3 is the age limit in seconds.
-- Uploads whose bytes all arrived only wait one minute, long enough for the client's own finish request.
-- name: lock_stale
update longshore_uploads
set lock_token = $1::text::uuid, lock_expires_at = now() + interval '15 seconds', release_requested = false
where id = (
  select id from longshore_uploads
  where status = 'uploading' and id > $2::text::uuid
    and (lock_token is null or lock_expires_at < now())
    and updated_at < now() - interval '1 second' *
      case when stored_bytes = size then least(60, $3::double precision) else $3::double precision end
  order by id
  limit 1
  for update skip locked
)
returning id::text, route, object_key, owner, input::text, file_name, content_type, size, stored_bytes,
          multipart_id, parts::text, status, result::text, failure_reason;

-- name: request_release
update longshore_uploads set release_requested = true
where id = $1::text::uuid and lock_token is not null;

-- No row means the lock was lost.
-- name: renew
update longshore_uploads set lock_expires_at = now() + interval '15 seconds'
where id = $1::text::uuid and lock_token = $2::text::uuid
returning release_requested;

-- $4 is a one-element array: [{"number": 1, "etag": "\"abc\""}]. No row means the lock was lost.
-- name: save_part
update longshore_uploads
set stored_bytes = $3::bigint, parts = parts || $4::text::jsonb, updated_at = now()
where id = $1::text::uuid and lock_token = $2::text::uuid
returning id::text;

-- No row means the lock was lost.
-- name: mark_stored
update longshore_uploads
set status = 'stored', result = $3::text::jsonb,
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()
where id = $1::text::uuid and lock_token = $2::text::uuid
returning id::text;

-- No row means the lock was lost.
-- name: mark_failed
update longshore_uploads
set status = 'failed', failure_reason = $3::text,
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()
where id = $1::text::uuid and lock_token = $2::text::uuid
returning id::text;

-- Fails an upload with `expired` if it didn't change for $3 seconds. No row means that it did, or that the lock was lost.
-- name: mark_expired
update longshore_uploads
set status = 'failed', failure_reason = 'expired',
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = now()
where id = $1::text::uuid and lock_token = $2::text::uuid
  and updated_at < now() - interval '1 second' * $3::double precision
returning id::text;

-- name: unlock
update longshore_uploads
set lock_token = null, lock_expires_at = null, release_requested = false
where id = $1::text::uuid and lock_token = $2::text::uuid;
