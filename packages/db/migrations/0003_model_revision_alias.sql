-- 0003：业务别名进入模型修订，草稿改动在发布前不影响线上目录
alter table model_revisions add column if not exists alias text;
update model_revisions mr set alias = m.alias from models m where mr.model_id = m.id and mr.alias is null;
