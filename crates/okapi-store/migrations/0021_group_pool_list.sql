-- 分组挂一个有序的池列表，取代「分组只指一个主池 + 池上的降级」（IMPLEMENTATION §11.85）。
-- 请求某个型号时取列表里第一个登记了它的池作主池、用那个池的调度策略，其后的池依次兜底；
-- 池可以被多个分组以不同顺序复用（Claude 订阅池、GPT 订阅池各管各的策略，按分组组合）。
-- 不做兼容：现有配置在这里展开成列表，旧列与策略里的 fallback_pools 一并删掉。

CREATE TABLE price_group_pools (
    group_code varchar(32) NOT NULL REFERENCES price_groups (group_code) ON DELETE CASCADE,
    pool_code varchar(32) NOT NULL REFERENCES channel_pools (pool_code),
    position smallint NOT NULL,
    CONSTRAINT price_group_pools_position_nonnegative CHECK (position >= 0),
    CONSTRAINT price_group_pools_pkey PRIMARY KEY (group_code, pool_code),
    CONSTRAINT price_group_pools_position_key UNIQUE (group_code, position)
);
COMMENT ON TABLE price_group_pools IS '分组的有序池列表：position 小的在前；分组没有任何行时按只有 default 池处理';
-- 删池前查「被哪些分组引用」、路由快照按池反查分组都走它
CREATE INDEX idx_price_group_pools_pool ON price_group_pools (pool_code);

-- 现有配置展开：分组原来的主池在前；主池的降级随后——策略里的多跳 fallback_pools 优先，没有才用列上的单跳。
-- 重复的、已不存在的池去掉，保留最靠前的一次。
WITH expanded AS (
    SELECT g.group_code, g.pool_code::text AS pool_code, 0::bigint AS ord
    FROM price_groups g
    UNION ALL
    SELECT g.group_code, btrim(fb.value), fb.ord
    FROM price_groups g
    JOIN channel_pools p ON p.pool_code = g.pool_code
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.policy -> 'fallback_pools') = 'array'
             THEN p.policy -> 'fallback_pools' ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS fb (value, ord)
    UNION ALL
    SELECT g.group_code, p.fallback_pool_code::text, 1
    FROM price_groups g
    JOIN channel_pools p ON p.pool_code = g.pool_code
    WHERE p.fallback_pool_code IS NOT NULL
      -- 策略里没有多跳链（缺字段时 jsonb_typeof 是 NULL：别让三值逻辑把整行滤掉）
      AND (CASE WHEN jsonb_typeof(p.policy -> 'fallback_pools') = 'array'
                THEN jsonb_array_length(p.policy -> 'fallback_pools') ELSE 0 END) = 0
),
firsts AS (
    SELECT DISTINCT ON (e.group_code, e.pool_code) e.group_code, e.pool_code, e.ord
    FROM expanded e
    JOIN channel_pools p ON p.pool_code = e.pool_code
    ORDER BY e.group_code, e.pool_code, e.ord
)
INSERT INTO price_group_pools (group_code, pool_code, position)
SELECT group_code, pool_code, (row_number() OVER (PARTITION BY group_code ORDER BY ord, pool_code) - 1)::smallint
FROM firsts;

UPDATE channel_pools
SET policy = policy - 'fallback_pools', policy_version = policy_version + 1, updated_at = now()
WHERE policy ? 'fallback_pools';

DROP INDEX IF EXISTS idx_price_groups_pool;
DROP INDEX IF EXISTS idx_channel_pools_fallback;
ALTER TABLE price_groups DROP COLUMN pool_code;
ALTER TABLE channel_pools DROP COLUMN fallback_pool_code;
