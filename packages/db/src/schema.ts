import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  boolean,
  doublePrecision,
  timestamp,
  jsonb,
  numeric,
  date,
  primaryKey,
  customType
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
  fromDriver: (v) => v,
  toDriver: (v) => v
});

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantKey: text('tenant_key').notNull(),
  appId: text('app_id').notNull(),
  openId: text('open_id').notNull(),
  displayName: text('display_name').notNull(),
  avatarUrl: text('avatar_url'),
  accountTag: text('account_tag').notNull(),
  platformRole: text('platform_role').notNull().default('member'),
  dailyImageLimit: integer('daily_image_limit'),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull(),
  digest: text('digest').notNull(),
  csrfToken: text('csrf_token').notNull(),
  userAgent: text('user_agent'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const oauthStates = pgTable('oauth_states', {
  id: uuid('id').defaultRandom().primaryKey(),
  stateDigest: text('state_digest').notNull(),
  binding: text('binding').notNull(),
  returnPath: text('return_path').notNull().default('/projects'),
  codeVerifier: text('code_verifier'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const projects = pgTable('projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  title: text('title').notNull(),
  headSeq: bigint('head_seq', { mode: 'number' }).notNull().default(0),
  coverVersionId: uuid('cover_version_id'),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const projectMembers = pgTable(
  'project_members',
  {
    projectId: uuid('project_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })]
);

export const userProjectPrefs = pgTable(
  'user_project_prefs',
  {
    userId: uuid('user_id').notNull(),
    projectId: uuid('project_id').notNull(),
    favorite: boolean('favorite').notNull().default(false),
    lastOpenedAt: timestamp('last_opened_at', { withTimezone: true })
  },
  (t) => [primaryKey({ columns: [t.userId, t.projectId] })]
);

export const channels = pgTable('channels', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  currentRevision: integer('current_revision').notNull().default(1),
  lastCheckAt: timestamp('last_check_at', { withTimezone: true }),
  lastCheckOk: boolean('last_check_ok'),
  lastCheckMessage: text('last_check_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const channelRevisions = pgTable('channel_revisions', {
  id: uuid('id').defaultRandom().primaryKey(),
  channelId: uuid('channel_id').notNull(),
  revision: integer('revision').notNull(),
  protocol: text('protocol').notNull(),
  baseUrl: text('base_url').notNull().default(''),
  limits: jsonb('limits').notNull().default({}),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const secrets = pgTable('secrets', {
  id: uuid('id').defaultRandom().primaryKey(),
  channelId: uuid('channel_id').notNull(),
  keyId: text('key_id').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  nonce: bytea('nonce').notNull(),
  tag: bytea('tag').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const models = pgTable('models', {
  id: uuid('id').defaultRandom().primaryKey(),
  channelId: uuid('channel_id').notNull(),
  alias: text('alias').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  published: boolean('published').notNull().default(false),
  sort: integer('sort').notNull().default(100),
  currentRevision: uuid('current_revision'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const modelRevisions = pgTable('model_revisions', {
  id: uuid('id').defaultRandom().primaryKey(),
  modelId: uuid('model_id').notNull(),
  revision: integer('revision').notNull(),
  alias: text('alias'),
  externalId: text('external_id').notNull(),
  capabilities: jsonb('capabilities').notNull(),
  defaults: jsonb('defaults').notNull().default({}),
  price: jsonb('price'),
  adapterVersion: text('adapter_version').notNull().default('1.0.0'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const nodes = pgTable('nodes', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').notNull(),
  type: text('type').notNull(),
  name: text('name').notNull(),
  x: doublePrecision('x').notNull().default(0),
  y: doublePrecision('y').notNull().default(0),
  params: jsonb('params').notNull().default({}),
  modelId: uuid('model_id'),
  currentVersionId: uuid('current_version_id'),
  contentRev: integer('content_rev').notNull().default(0),
  layoutRev: integer('layout_rev').notNull().default(0),
  outputRev: integer('output_rev').notNull().default(0),
  nextVersion: integer('next_version').notNull().default(1),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const files = pgTable('files', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').notNull(),
  sha256: text('sha256').notNull(),
  storageKey: text('storage_key').notNull(),
  mime: text('mime').notNull(),
  bytes: bigint('bytes', { mode: 'number' }).notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  variants: jsonb('variants').notNull(),
  state: text('state').notNull().default('staged'),
  uploaderId: uuid('uploader_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const versions = pgTable('versions', {
  id: uuid('id').defaultRandom().primaryKey(),
  nodeId: uuid('node_id').notNull(),
  projectId: uuid('project_id').notNull(),
  number: integer('number').notNull(),
  fileId: uuid('file_id').notNull(),
  jobId: uuid('job_id'),
  outputIndex: integer('output_index'),
  creatorId: uuid('creator_id'),
  configSnapshot: jsonb('config_snapshot'),
  inputHash: text('input_hash'),
  basedOnOldConfig: boolean('based_on_old_config').notNull().default(false),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const versionInputs = pgTable(
  'version_inputs',
  {
    versionId: uuid('version_id').notNull(),
    position: integer('position').notNull(),
    sourceVersionId: uuid('source_version_id').notNull(),
    originalMode: text('original_mode').notNull().default('follow')
  },
  (t) => [primaryKey({ columns: [t.versionId, t.position] })]
);

export const edges = pgTable('edges', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  targetId: uuid('target_id').notNull(),
  position: integer('position').notNull(),
  mode: text('mode').notNull().default('follow'),
  pinnedVersionId: uuid('pinned_version_id'),
  rev: integer('rev').notNull().default(1),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const nodeLeases = pgTable('node_leases', {
  nodeId: uuid('node_id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  tabId: text('tab_id').notNull(),
  leaseId: uuid('lease_id').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const jobs = pgTable('jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').notNull(),
  nodeId: uuid('node_id').notNull(),
  userId: uuid('user_id').notNull(),
  requestId: uuid('request_id').notNull(),
  status: text('status').notNull(),
  snapshot: jsonb('snapshot').notNull().default({}),
  outputRev: integer('output_rev').notNull().default(0),
  attempt: integer('attempt').notNull().default(0),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull().defaultNow(),
  upstreamId: text('upstream_id'),
  upstreamIdempotencyKey: text('upstream_idempotency_key'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  warnings: jsonb('warnings').notNull().default([]),
  cancelRequested: boolean('cancel_requested').notNull().default(false),
  modelRevisionId: uuid('model_revision_id'),
  channelId: uuid('channel_id'),
  requestedCount: integer('requested_count').notNull().default(1),
  estimatedAmount: numeric('estimated_amount', { precision: 18, scale: 6 }),
  reportedAmount: numeric('reported_amount', { precision: 18, scale: 6 }),
  currency: text('currency'),
  usageSource: text('usage_source'),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  stagedResults: jsonb('staged_results'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true })
});

export const jobInputs = pgTable(
  'job_inputs',
  {
    jobId: uuid('job_id').notNull(),
    position: integer('position').notNull(),
    versionId: uuid('version_id').notNull()
  },
  (t) => [primaryKey({ columns: [t.jobId, t.position] })]
);

export const quotaDaily = pgTable(
  'quota_daily',
  {
    userId: uuid('user_id').notNull(),
    day: date('day').notNull(),
    reserved: integer('reserved').notNull().default(0),
    settled: integer('settled').notNull().default(0)
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })]
);

export const usageLedger = pgTable('usage_ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  jobId: uuid('job_id').notNull(),
  kind: text('kind').notNull(),
  amount: numeric('amount', { precision: 18, scale: 6 }),
  currency: text('currency'),
  units: integer('units').notNull().default(0),
  source: text('source').notNull().default('estimate'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const projectEvents = pgTable('project_events', {
  id: bigint('id', { mode: 'number' }).primaryKey(),
  projectId: uuid('project_id').notNull(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  opId: uuid('op_id'),
  actorId: uuid('actor_id'),
  kind: text('kind').notNull(),
  payload: jsonb('payload').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const commandReceipts = pgTable(
  'command_receipts',
  {
    actorId: uuid('actor_id').notNull(),
    opId: uuid('op_id').notNull(),
    projectId: uuid('project_id').notNull(),
    payloadHash: text('payload_hash').notNull(),
    result: jsonb('result').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.actorId, t.opId] })]
);

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  resourceType: text('resource_type').notNull(),
  resourceId: text('resource_id'),
  redactedDiff: jsonb('redacted_diff').notNull().default({}),
  traceId: text('trace_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  beatAt: timestamp('beat_at', { withTimezone: true }).notNull().defaultNow(),
  info: jsonb('info').notNull().default({})
});

export const systemState = pgTable('system_state', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const modelTestRuns = pgTable('model_test_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  modelId: uuid('model_id').notNull(),
  actorId: uuid('actor_id'),
  prompt: text('prompt').notNull(),
  paid: boolean('paid').notNull().default(false),
  ok: boolean('ok').notNull().default(false),
  durationMs: integer('duration_ms'),
  width: integer('width'),
  height: integer('height'),
  errorCategory: text('error_category'),
  message: text('message'),
  requestDigest: text('request_digest'),
  fileId: uuid('file_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const schemaMigrations = pgTable('schema_migrations', {
  version: text('version').primaryKey(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow()
});
