-- 1. 管理员多角色绑定：支持给单个管理员同时绑定多个自定义角色（权限取并集）。
--    保留 users.admin_role_id 作为兼容列（写入时同步为排序后的首个角色 ID，空集置 NULL；
--    鉴权读取时合并 user_admin_roles 与 users.admin_role_id，兼容既有直写 SQL 测试与脚本）。
CREATE TABLE user_admin_roles (
    user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    admin_role_id bigint NOT NULL REFERENCES admin_roles (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT user_admin_roles_pkey PRIMARY KEY (user_id, admin_role_id)
);
COMMENT ON TABLE user_admin_roles IS '管理员多自定义角色绑定表；无任何绑定时 admin(10) 沿用默认全权语义';
CREATE INDEX idx_user_admin_roles_role ON user_admin_roles (admin_role_id);

INSERT INTO user_admin_roles (user_id, admin_role_id)
SELECT id, admin_role_id
FROM users
WHERE admin_role_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- 2. API key 细粒度能力作用域：NULL / 空数组 = 不限；非空时为受限子 key（仅允许命中集合内的接口域）。
--    合法值域见 okapi_api::permissions::API_KEY_SCOPES。
ALTER TABLE api_keys ADD COLUMN scopes jsonb;
COMMENT ON COLUMN api_keys.scopes IS 'API key 能力作用域白名单（JSON 字符串数组；NULL = 不限）';
