-- 已冻结的任务输入和历史版本仍需引用原图，删除仅撤下可选版本。
alter table versions add column if not exists deleted_at timestamptz;
create index if not exists versions_visible_by_node on versions (node_id, number desc) where deleted_at is null;
