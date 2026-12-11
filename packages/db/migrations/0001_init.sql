-- AI 图像工作台初始迁移。所有迁移可从空库重放。
-- 主键 UUID，时间 UTC timestamptz，金额 decimal + currency。

create extension if not exists pgcrypto;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  tenant_key text not null,
  app_id text not null,
  open_id text not null,
  display_name text not null,
  avatar_url text,
  account_tag text not null,
  platform_role text not null default 'member' check (platform_role in ('member','admin')),
  daily_image_limit integer,
  disabled_at timestamptz,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_key, app_id, open_id)
);

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  digest text not null unique,
  csrf_token text not null,
  user_agent text,
  expires_at timestamptz not null,
  absolute_expires_at timestamptz not null,
  revoked_at timestamptz,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions (user_id);

create table if not exists oauth_states (
  id uuid primary key default gen_random_uuid(),
  state_digest text not null unique,
  binding text not null,
  return_path text not null default '/projects',
  code_verifier text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists oauth_states_expires_idx on oauth_states (expires_at);

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users(id),
  title text not null,
  head_seq bigint not null default 0,
  cover_version_id uuid,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_owner_idx on projects (owner_id);
create index if not exists projects_deleted_idx on projects (deleted_at);

create table if not exists project_members (
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('viewer','editor')),
  created_at timestamptz not null default now(),
  primary key (project_id, user_id)
);

create table if not exists user_project_prefs (
  user_id uuid not null references users(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  favorite boolean not null default false,
  last_opened_at timestamptz,
  primary key (user_id, project_id)
);

create table if not exists channels (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  enabled boolean not null default true,
  current_revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists channel_revisions (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references channels(id) on delete cascade,
  revision integer not null,
  protocol text not null check (protocol in ('openai-images','gemini','mock')),
  base_url text not null default '',
  limits jsonb not null default '{}'::jsonb,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (channel_id, revision)
);

create table if not exists secrets (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null unique references channels(id) on delete cascade,
  key_id text not null,
  ciphertext bytea not null,
  nonce bytea not null,
  tag bytea not null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists models (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references channels(id) on delete cascade,
  alias text not null,
  enabled boolean not null default true,
  published boolean not null default false,
  sort integer not null default 100,
  current_revision uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists models_channel_idx on models (channel_id);

create table if not exists model_revisions (
  id uuid primary key default gen_random_uuid(),
  model_id uuid not null references models(id) on delete cascade,
  revision integer not null,
  external_id text not null,
  capabilities jsonb not null,
  defaults jsonb not null default '{}'::jsonb,
  price jsonb,
  adapter_version text not null default '1.0.0',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (model_id, revision)
);

create table if not exists nodes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  type text not null check (type in ('asset','generate','note')),
  name text not null,
  x double precision not null default 0,
  y double precision not null default 0,
  params jsonb not null default '{}'::jsonb,
  model_id uuid references models(id),
  current_version_id uuid,
  content_rev integer not null default 0,
  layout_rev integer not null default 0,
  output_rev integer not null default 0,
  next_version integer not null default 1,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, id)
);
create index if not exists nodes_project_active_idx on nodes (project_id) where deleted_at is null;

create table if not exists files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  sha256 text not null,
  storage_key text not null,
  mime text not null,
  bytes bigint not null,
  width integer not null,
  height integer not null,
  variants jsonb not null,
  state text not null default 'staged' check (state in ('staged','ready','orphaned')),
  uploader_id uuid references users(id),
  created_at timestamptz not null default now(),
  unique (project_id, sha256)
);

create table if not exists versions (
  id uuid primary key default gen_random_uuid(),
  node_id uuid not null,
  project_id uuid not null,
  number integer not null,
  file_id uuid not null references files(id),
  job_id uuid,
  output_index integer,
  creator_id uuid references users(id),
  config_snapshot jsonb,
  input_hash text,
  based_on_old_config boolean not null default false,
  created_at timestamptz not null default now(),
  unique (node_id, number),
  unique (node_id, id),
  foreign key (project_id, node_id) references nodes(project_id, id) on delete cascade
);
create index if not exists versions_node_idx on versions (node_id, number desc);
-- 任务 + 输出序号唯一，防止重复入库
create unique index if not exists versions_job_output_idx on versions (job_id, output_index) where job_id is not null;

-- 版本输入：按槽位记录生成时解析到的来源版本，顺序唯一；历史来源禁止级联删除
create table if not exists version_inputs (
  version_id uuid not null references versions(id) on delete cascade,
  position integer not null,
  source_version_id uuid not null references versions(id),
  original_mode text not null default 'follow' check (original_mode in ('follow','pinned')),
  primary key (version_id, position)
);
create index if not exists version_inputs_source_idx on version_inputs (source_version_id);

-- 当前版本必须属于本节点（延迟到事务提交时校验）
alter table nodes drop constraint if exists nodes_current_version_fk;
alter table nodes add constraint nodes_current_version_fk
  foreign key (id, current_version_id) references versions(node_id, id)
  deferrable initially deferred;

create table if not exists edges (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  source_id uuid not null,
  target_id uuid not null,
  position integer not null,
  mode text not null default 'follow' check (mode in ('follow','pinned')),
  pinned_version_id uuid,
  rev integer not null default 1,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (project_id, source_id) references nodes(project_id, id) on delete cascade,
  foreign key (project_id, target_id) references nodes(project_id, id) on delete cascade
);
create unique index if not exists edges_active_position_idx on edges (target_id, position) where deleted_at is null;
create index if not exists edges_project_idx on edges (project_id);
create index if not exists edges_source_idx on edges (source_id) where deleted_at is null;

alter table edges drop constraint if exists edges_pinned_version_fk;
alter table edges add constraint edges_pinned_version_fk
  foreign key (source_id, pinned_version_id) references versions(node_id, id)
  deferrable initially deferred;

create table if not exists node_leases (
  node_id uuid primary key references nodes(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  tab_id text not null,
  lease_id uuid not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists node_leases_project_idx on node_leases (project_id);

create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  node_id uuid not null references nodes(id) on delete cascade,
  user_id uuid not null references users(id),
  request_id uuid not null,
  status text not null check (status in ('queued','claimed','dispatching','running','persisting','succeeded','partial','failed','canceled','unknown','abandoned')),
  snapshot jsonb not null default '{}'::jsonb,
  output_rev integer not null default 0,
  attempt integer not null default 0,
  lease_until timestamptz,
  next_run_at timestamptz not null default now(),
  upstream_id text,
  upstream_idempotency_key text,
  error_code text,
  error_message text,
  warnings jsonb not null default '[]'::jsonb,
  cancel_requested boolean not null default false,
  model_revision_id uuid references model_revisions(id),
  channel_id uuid references channels(id),
  requested_count integer not null default 1,
  estimated_amount numeric(18,6),
  reported_amount numeric(18,6),
  currency text,
  usage_source text check (usage_source in ('estimate','reported','unknown')),
  dispatched_at timestamptz,
  staged_results jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (user_id, request_id)
);
create unique index if not exists jobs_active_node_idx on jobs (node_id)
  where status in ('queued','claimed','dispatching','running','persisting','unknown');
create index if not exists jobs_queue_idx on jobs (status, next_run_at);
create index if not exists jobs_project_idx on jobs (project_id, created_at desc);
create index if not exists jobs_lease_idx on jobs (status, lease_until);

create table if not exists job_inputs (
  job_id uuid not null references jobs(id) on delete cascade,
  position integer not null,
  version_id uuid not null references versions(id),
  primary key (job_id, position)
);

create table if not exists quota_daily (
  user_id uuid not null references users(id) on delete cascade,
  day date not null,
  reserved integer not null default 0,
  settled integer not null default 0,
  primary key (user_id, day)
);

create table if not exists usage_ledger (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  kind text not null check (kind in ('reserve','settle','release')),
  amount numeric(18,6),
  currency text,
  units integer not null default 0,
  source text not null default 'estimate',
  created_at timestamptz not null default now(),
  unique (job_id, kind)
);

create table if not exists project_events (
  id bigserial primary key,
  project_id uuid not null references projects(id) on delete cascade,
  seq bigint not null,
  op_id uuid,
  actor_id uuid references users(id),
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (project_id, seq)
);
create index if not exists project_events_project_seq_idx on project_events (project_id, seq);
create index if not exists project_events_created_idx on project_events (created_at);

create table if not exists command_receipts (
  actor_id uuid not null references users(id) on delete cascade,
  op_id uuid not null,
  project_id uuid not null references projects(id) on delete cascade,
  payload_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (actor_id, op_id)
);
create index if not exists command_receipts_created_idx on command_receipts (created_at);

create table if not exists audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references users(id),
  action text not null,
  resource_type text not null,
  resource_id text,
  redacted_diff jsonb not null default '{}'::jsonb,
  trace_id text,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_created_idx on audit_logs (created_at desc);

create table if not exists worker_heartbeats (
  worker_id text primary key,
  beat_at timestamptz not null default now(),
  info jsonb not null default '{}'::jsonb
);

create table if not exists system_state (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists model_test_runs (
  id uuid primary key default gen_random_uuid(),
  model_id uuid not null references models(id) on delete cascade,
  actor_id uuid references users(id),
  prompt text not null,
  paid boolean not null default false,
  ok boolean not null default false,
  duration_ms integer,
  width integer,
  height integer,
  error_category text,
  message text,
  request_digest text,
  file_id uuid references files(id),
  created_at timestamptz not null default now()
);

create table if not exists schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);
