-- Longshore v0.1, for SQLite 3.35 or later. Copy this into your own migrations.
create table longshore_uploads (
  id                text not null primary key,
  route             text not null,
  object_key        text not null,
  owner             text not null,
  input             text not null, -- JSON, like parts and result.
  file_name         text,
  content_type      text not null,
  size              integer not null check (size > 0),
  stored_bytes      integer not null default 0,
  multipart_id      text not null,
  parts             text not null default '[]',
  status            text not null default 'uploading'
                    check (status in ('uploading', 'stored', 'failed')),
  result            text,
  failure_reason    text,
  lock_token        text,
  lock_expires_at   text, -- All times are in UTC, such as 2026-12-25 13:30:00.000.
  release_requested integer not null default 0,
  created_at        text not null default (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at        text not null default (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- Keeps cleanup fast once most uploads are stored.
create index longshore_uploads_unfinished on longshore_uploads (id) where status = 'uploading';
