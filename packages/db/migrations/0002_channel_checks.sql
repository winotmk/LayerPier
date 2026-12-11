-- 0002：渠道最近检查结果与运维状态字段
alter table channels add column if not exists last_check_at timestamptz;
alter table channels add column if not exists last_check_ok boolean;
alter table channels add column if not exists last_check_message text;
