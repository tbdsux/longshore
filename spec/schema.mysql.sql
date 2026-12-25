-- Longshore v0.1, for MySQL 8. Copy this into your own migrations.
create table longshore_uploads (
  id                char(36) character set ascii collate ascii_bin primary key,
  route             text not null,
  object_key        text not null,
  owner             text not null,
  input             json not null,
  file_name         text,
  content_type      text not null,
  size              bigint not null check (size > 0),
  stored_bytes      bigint not null default 0,
  multipart_id      text not null,
  parts             json not null default (json_array()),
  status            enum('uploading', 'stored', 'failed') not null default 'uploading',
  result            json,
  failure_reason    text,
  lock_token        char(36) character set ascii collate ascii_bin,
  lock_expires_at   datetime(3), -- All times are in UTC.
  release_requested boolean not null default false,
  created_at        datetime(3) not null default (utc_timestamp(3)),
  updated_at        datetime(3) not null default (utc_timestamp(3)),

  -- Keeps cleanup fast once most uploads are stored.
  index longshore_uploads_unfinished (status, id)
) character set utf8mb4 collate utf8mb4_bin;
