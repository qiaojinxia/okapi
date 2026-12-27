-- 补回 audit_logs_default_created：保留策略逐批清理 DEFAULT 分区要按 created_at 有序取数（见 0005）。
-- 0015 在父表建 idx_audit_created_id 时，PostgreSQL 判断索引是否等价不看升降序，直接把 0005 的这个
-- 分区索引挂到了父索引下面；0023 删父索引时它就一起被删了。
CREATE INDEX IF NOT EXISTS audit_logs_default_created ON audit_logs_default (created_at, id);
