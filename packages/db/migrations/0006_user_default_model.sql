-- 跨设备保留个人默认模型。模型停用时客户端退回可用模型。
alter table users add column if not exists default_model_id uuid references models(id) on delete set null;
