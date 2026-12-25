-- Longshore v0.1. Copy this into your own migrations.
create table longshore_uploads (
  id                uuid primary key,
  route             text not null,
  object_key        text not null,
  owner             text not null,
  input             jsonb not null,
  file_name         text,
  content_type      text not null,
  size              bigint not null check (size > 0),
  stored_bytes      bigint not null default 0,
  multipart_id      text not null,
  parts             jsonb not null default '[]',
  status            text not null default 'uploading'
                    check (status in ('uploading', 'stored', 'failed')),
  result            jsonb,
  failure_reason    text,
  lock_token        uuid,
  lock_expires_at   timestamptz,
  release_requested boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Keeps cleanup fast once most uploads are stored.
create index longshore_uploads_unfinished on longshore_uploads (id) where status = 'uploading';
