-- The example apps' own tables. Longshore's table is in spec/schema.sql.
create table if not exists files (
  id         uuid primary key,
  key        text not null,
  user_id    text not null,
  project_id text not null,
  size       bigint,
  status     text not null default 'pending',
  reason     text
);

-- Stands in for a job queue. The primary key makes adding the same job twice harmless.
create table if not exists jobs (
  id   text primary key,
  name text not null
);
