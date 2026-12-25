-- Every state change Longshore makes in MySQL, shared by all servers. The names, parameters and columns are those of
-- queries.sql, which also says what each query is for.
--
-- MySQL has no `returning`. If a query changed a row and there is another one called `<name>_row`, the server runs that next
-- with the same parameters and uses its row. `get` only has the second one.
-- Drivers only know `?`, so the server replaces every `$1` and passes a parameter as often as it is used.

-- name: insert
insert into longshore_uploads
  (id, route, object_key, owner, input, content_type, size, multipart_id, file_name)
values
  ($1, $2, $3, $4, $5, $6, $7, $8, $9);

-- name: get_row
select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,
       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason
from longshore_uploads
where id = $1;

-- name: delete
delete from longshore_uploads where id = $1;

-- name: lock
update longshore_uploads
set lock_token = $2, lock_expires_at = utc_timestamp(3) + interval 15 second,
    release_requested = false, updated_at = utc_timestamp(3)
where id = $1 and status = 'uploading'
  and (lock_token is null or lock_expires_at < utc_timestamp(3));

-- name: lock_row
select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,
       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason
from longshore_uploads
where id = $1 and lock_token = $2;

-- Without the index hint, MySQL may walk the primary key instead, and lock every ended upload on the way.
-- name: lock_stale
update longshore_uploads
join (
  select id from longshore_uploads force index (longshore_uploads_unfinished)
  where status = 'uploading' and id > $2
    and (lock_token is null or lock_expires_at < utc_timestamp(3))
    and updated_at < utc_timestamp(3) - interval if(stored_bytes = size, least(60, $3), $3) second
  order by id
  limit 1
  for update skip locked
) as next using (id)
set lock_token = $1, lock_expires_at = utc_timestamp(3) + interval 15 second, release_requested = false;

-- name: lock_stale_row
select id, route, object_key, owner, cast(input as char) as input, file_name, content_type, size, stored_bytes,
       multipart_id, cast(parts as char) as parts, status, cast(result as char) as result, failure_reason
from longshore_uploads force index (longshore_uploads_unfinished)
where status = 'uploading' and id > $2 and lock_token = $1
order by id
limit 1;

-- name: request_release
update longshore_uploads set release_requested = true
where id = $1 and lock_token is not null;

-- Always moves the time, even if the clock went back. Many drivers don't count a row that keeps its values as changed, and the
-- server would then think that the lock was lost.
-- name: renew
update longshore_uploads
set lock_expires_at = greatest(utc_timestamp(3) + interval 15 second, lock_expires_at + interval 1000 microsecond)
where id = $1 and lock_token = $2;

-- name: renew_row
select release_requested from longshore_uploads where id = $1 and lock_token = $2;

-- name: save_part
update longshore_uploads
set stored_bytes = $3, parts = json_merge_preserve(parts, $4), updated_at = utc_timestamp(3)
where id = $1 and lock_token = $2;

-- name: mark_stored
update longshore_uploads
set status = 'stored', result = $3,
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)
where id = $1 and lock_token = $2;

-- name: mark_failed
update longshore_uploads
set status = 'failed', failure_reason = $3,
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)
where id = $1 and lock_token = $2;

-- name: mark_expired
update longshore_uploads
set status = 'failed', failure_reason = 'expired',
    lock_token = null, lock_expires_at = null, release_requested = false, updated_at = utc_timestamp(3)
where id = $1 and lock_token = $2 and updated_at < utc_timestamp(3) - interval $3 second;

-- name: unlock
update longshore_uploads
set lock_token = null, lock_expires_at = null, release_requested = false
where id = $1 and lock_token = $2;
