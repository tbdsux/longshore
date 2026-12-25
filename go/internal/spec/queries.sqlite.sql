-- Every state change Longshore makes in SQLite, shared by all servers. The names, parameters and columns are those of
-- queries.sql, which also says what each query is for.
--
-- Every query returns a row if it changed one, because better-sqlite3 refuses to read from a query that can't.
-- Drivers disagree about `$1`, so the server replaces it with `?` and passes a parameter as often as it is used.

-- name: insert
insert into longshore_uploads
  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)
values
  ($1, $2, $3, $4, $5, $6, $7, $8, $9)
returning id;

-- name: get
select id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,
       multipart_id, parts, status, result, failure_reason
from longshore_uploads
where id = $1;

-- name: delete
delete from longshore_uploads where id = $1 returning id;

-- name: lock
update longshore_uploads
set lock_token = $2, lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds'),
    release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
where id = $1 and status = 'uploading'
  and (lock_token is null or lock_expires_at < strftime('%Y-%m-%d %H:%M:%f', 'now'))
returning id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,
          multipart_id, parts, status, result, failure_reason;

-- name: lock_stale
update longshore_uploads
set lock_token = $1, lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds'), release_requested = 0
where id = (
  select id from longshore_uploads
  where status = 'uploading' and id > $2
    and (lock_token is null or lock_expires_at < strftime('%Y-%m-%d %H:%M:%f', 'now'))
    and updated_at < strftime('%Y-%m-%d %H:%M:%f', 'now',
      '-' || case when stored_bytes = size then min(60, $3) else $3 end || ' seconds')
  order by id
  limit 1
)
returning id, route, object_key, owner, input, file_name, content_type, size, stored_bytes,
          multipart_id, parts, status, result, failure_reason;

-- name: request_release
update longshore_uploads set release_requested = 1
where id = $1 and lock_token is not null
returning id;

-- name: renew
update longshore_uploads set lock_expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '+15 seconds')
where id = $1 and lock_token = $2
returning release_requested;

-- $4 is an array with one part. This adds it as text, so that SQLite needs no JSON functions.
-- name: save_part
update longshore_uploads
set stored_bytes = $3, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
    parts = case parts when '[]' then $4 else substr(parts, 1, length(parts) - 1) || ',' || substr($4, 2) end
where id = $1 and lock_token = $2
returning id;

-- name: mark_stored
update longshore_uploads
set status = 'stored', result = $3,
    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
where id = $1 and lock_token = $2
returning id;

-- name: mark_failed
update longshore_uploads
set status = 'failed', failure_reason = $3,
    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
where id = $1 and lock_token = $2
returning id;

-- name: mark_expired
update longshore_uploads
set status = 'failed', failure_reason = 'expired',
    lock_token = null, lock_expires_at = null, release_requested = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
where id = $1 and lock_token = $2
  and updated_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-' || $3 || ' seconds')
returning id;

-- name: unlock
update longshore_uploads
set lock_token = null, lock_expires_at = null, release_requested = 0
where id = $1 and lock_token = $2
returning id;
