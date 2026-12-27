-- reserve：余额预扣 + key 级限速/并发准入（docs/database.md §2.2）
-- KEYS[1] bal:{uid}
-- KEYS[2] rl:{uid}:k:<kid>:rpm:<bucket>  KEYS[3] rl:{uid}:k:<kid>:tpm:<bucket>
-- KEYS[4] rl:{uid}:k:<kid>:rpd:<day>     KEYS[5] conc:{uid}:k:<kid>
-- KEYS[6] rl:{uid}:k:<kid>:tpd:<day>     KEYS[7] clean:{uid}（零 PG 快路径租约）
-- KEYS[8] kb:{uid}（限额 key 的预算租约，见 key_lease.lua）
-- ARGV[1] request_id  ARGV[2] est_micro  ARGV[3] ttl_ms（截止时间在脚本里按 Redis TIME 算）
-- ARGV[4] rpm_cap  ARGV[5] tpm_cap  ARGV[6] rpd_cap  ARGV[7] conc_cap  ARGV[8] tpd_cap
-- ARGV[9] est_tokens  ARGV[10] api_key_id  ARGV[11] now_unix_s
-- ARGV[12] mode（可选：'fast' 仅在 clean:{uid} 有效时放行，否则返回 SLOW_PATH；'stamp' 成功后写入 clean:{uid}）
-- ARGV[13] clean_until_unix（mode='stamp'）  ARGV[14] clean_ttl_secs（mode='stamp'）
-- ARGV[15] key 预算：'' 不限额；'lease' 只认预算租约（mode='fast'，不够就 SLOW_PATH）；
--          十进制 = 慢路径刚从 PG 读到的「限额 − 已结算 − 持久冻结」，脚本再减在途后校验
-- 全部 KEYS 同 {uid} hash-tag（Cluster 单槽原子）。cap<=0 = 不限。
-- 预扣字段值 = "<est_micro>|<deadline_ms>|<api_key_id>|<pool>"（pool 0 钱包 / 1 订阅池；
-- 释放时按 kid 归还并发槽、按 pool 回到同一个池）。
-- 选池（IMPLEMENTATION §11.28）：订阅池 sub > 0 且 now < sub_until → 从 sub 扣，**不校验足额**
-- （允许最后一笔越界，下窗重置）；否则钱包，avail >= est 才放行（fail-closed）。
-- 精度注：整数绝对值与递增结果最多 2^53-1，超出在写入前拒绝。

-- 原预扣存在时，重复调用不能重新准入：否则再次扣款却覆盖唯一恢复记录。
-- 必须在限流与选池之前检查，订阅越界/窗口变更也不能让同请求改扣钱包。
-- 不延长 deadline、不改写旧/异常格式记录，由原请求或对账路径处理。
-- 单次 HMGET 一次取回预扣回执、订阅池与余额字段，把对 bal:{uid} 的 6~7 次独立哈希命令坍缩为 1 次。
local bal_fields = redis.call('HMGET', KEYS[1], 'r:' .. ARGV[1], 'sub', 'sub_until', 'sub_epoch', 'avail')
if bal_fields[1] then
    return {0, 'RESERVATION_EXISTS'}
end
local bal_has_known_field = bal_fields[2] or bal_fields[3] or bal_fields[4] or bal_fields[5]

local maximum = 9007199254740991
local function integer(raw, signed)
    if type(raw) ~= 'string' then return nil end
    if raw ~= '0' and not string.match(raw, '^[1-9][0-9]*$')
        and not (signed and string.match(raw, '^%-[1-9][0-9]*$')) then return nil end
    local value = tonumber(raw)
    if not value or math.abs(value) > maximum then return nil end
    return value
end

local est = integer(ARGV[2], false)
local est_tokens = integer(ARGV[9], false)
local ttl = integer(ARGV[3], false)
if not est or not est_tokens or not ttl then return {0, 'INVALID_RESERVATION'} end

local mode = ARGV[12] or ''
if mode == 'fast' then
    local clean_until = integer(redis.call('GET', KEYS[7]) or '', false)
    local now_fast = integer(ARGV[11] or '', false)
    if not clean_until or not now_fast or clean_until <= now_fast then
        return {0, 'SLOW_PATH'}
    end
    if not bal_has_known_field and redis.call('EXISTS', KEYS[1]) == 0 then
        return {0, 'SLOW_PATH'}
    end
    local sub_until_fast = integer(bal_fields[3] or '0', true)
    if not sub_until_fast or (sub_until_fast > 0 and now_fast >= sub_until_fast) then
        return {0, 'SLOW_PATH'}
    end
end

local budget = ARGV[15] or ''
local budget_left = nil
if budget == 'lease' then
    -- 租约缺失、过期或额度不够都不在这里下结论：退回慢路径按 PG 现值重算。
    -- left <= 0 时连免费请求（est = 0）也不放：已用满的 key 由 PG 判拒绝。
    local left, till = key_lease_read(KEYS[8], ARGV[10])
    local now_lease = integer(ARGV[11] or '', false)
    if mode ~= 'fast' or not left or not now_lease or till <= now_lease or left <= 0 or left < est then
        return {0, 'SLOW_PATH'}
    end
elseif budget ~= '' then
    local ceiling = integer(budget, false)
    if not ceiling then return {0, 'INVALID_RESERVATION'} end
    local reserved = key_reserved(KEYS[1], ARGV[10])
    if not reserved then return {0, 'ADMISSION_STATE_INVALID'} end
    budget_left = ceiling - reserved - est
    if budget_left < 0 then return {0, 'KEY_QUOTA'} end
end

-- A script is isolated, but Redis does not roll back writes on runtime errors.
-- Validate ALL counters, including unlimited ones, before changing any state.
local increments = {1, est_tokens, 1, 1, est_tokens}
local current, caps, had_counter = {}, {}, {}
for i = 1, 5 do
    caps[i] = tonumber(ARGV[i + 3])
    if not caps[i] or caps[i] > maximum then return {0, 'INVALID_RESERVATION'} end
    local raw = redis.pcall('GET', KEYS[i + 1])
    if raw == false then
        had_counter[i] = false
        current[i] = 0
    else
        had_counter[i] = true
        current[i] = integer(raw, false)
    end
    if not current[i] or current[i] > maximum - increments[i] then
        return {0, 'ADMISSION_STATE_INVALID'}
    end
end
local axes = {'rpm', 'tpm', 'rpd'}
for i = 1, 3 do
    if caps[i] > 0 and current[i] + increments[i] > caps[i] then
        return {0, 'RATE_LIMITED', axes[i]}
    end
end
if caps[5] > 0 and current[5] + increments[5] > caps[5] then
    return {0, 'RATE_LIMITED', 'tpd'}
end
local durable_slots = nil
if caps[4] > 0 then
    durable_slots = durable_concurrency(KEYS[1], ARGV[10])
    if not durable_slots then return {0, 'HOLD_RECOVERY_REQUIRED'} end
    if current[4] + 1 > caps[4] - durable_slots then return {0, 'RATE_LIMITED', 'concurrency'} end
end

local now = tonumber(ARGV[11] or '0')
local sub = integer(bal_fields[2] or '0', true)
local sub_until = integer(bal_fields[3] or '0', true)
if not sub or not sub_until then return {0, 'ADMISSION_STATE_INVALID'} end

local field = 'avail'
local pool = 0
local epoch = ''
if sub > 0 and now < sub_until then
    field = 'sub'
    pool = 1
    epoch = bal_fields[4] or ''
    if epoch ~= '' and not ledger_epoch(epoch) then return {0, 'ADMISSION_STATE_INVALID'} end
else
    local bal = integer(bal_fields[5] or '0', true)
    if not bal then return {0, 'ADMISSION_STATE_INVALID'} end
    if bal < est then
        return {0, 'INSUFFICIENT', bal_fields[5] or '0'}
    end
    -- est 为 0 的免费请求在余额键整个不存在时也走得到这里，而后面的 HINCRBY 0 / HSET 会把键建出来，
    -- 抹掉「热账本丢了」唯一的信号（balance_present 就是 EXISTS bal:{uid}）：之后付费请求只看到余额 0，
    -- 再也不会触发按 PG 重建。键不存在就按余额不足返回，由网关先重建再放行。
    if est == 0 and not bal_has_known_field and redis.call('EXISTS', KEYS[1]) == 0 then
        return {0, 'INSUFFICIENT', '0'}
    end
end

-- Keep large safe integers as decimal strings when passing them to Redis.
local new_bal = redis.call('HINCRBY', KEYS[1], field, est == 0 and '0' or '-' .. ARGV[2])
if durable_slots then redis.call('HSET', KEYS[1], 'hc:' .. ARGV[10], tostring(durable_slots)) end
-- 截止时间用 Redis 自己的时钟：sweep 也按 Redis TIME 判过期，网关与 worker 的本机时钟漂移
-- 不再缩放在途保护窗（以前网关写、worker 判，时钟差超过 TTL 就会把正在输出的请求提前退款）。
local clock = redis.call('TIME')
local deadline = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000) + ttl
local receipt = ARGV[2] .. '|' .. string.format('%.0f', deadline) .. '|' .. ARGV[10] .. '|' .. pool
if epoch ~= '' then receipt = receipt .. '|w:' .. epoch end
redis.call('HSET', KEYS[1], 'r:' .. ARGV[1], receipt)
redis.call('INCR', KEYS[2]); if not had_counter[1] then redis.call('EXPIRE', KEYS[2], 120) end
redis.call('INCRBY', KEYS[3], ARGV[9]); if not had_counter[2] then redis.call('EXPIRE', KEYS[3], 120) end
redis.call('INCR', KEYS[4]); if not had_counter[3] then redis.call('EXPIRE', KEYS[4], 172800) end
redis.call('INCR', KEYS[5]); redis.call('EXPIRE', KEYS[5], 3600)
redis.call('INCRBY', KEYS[6], ARGV[9]); if not had_counter[5] then redis.call('EXPIRE', KEYS[6], 172800) end
local leased = false
if mode == 'stamp' and not (sub_until > 0 and now >= sub_until) then
    local clean_until = integer(ARGV[13] or '', false)
    local clean_ttl = integer(ARGV[14] or '', false)
    if clean_until and clean_ttl and clean_ttl > 0 then
        redis.call('SET', KEYS[7], ARGV[13], 'EX', clean_ttl)
        if budget_left then
            redis.pcall('HSET', KEYS[8], ARGV[10], ledger_decimal(budget_left) .. '|' .. ARGV[13])
            redis.pcall('EXPIRE', KEYS[8], clean_ttl)
            leased = true
        end
    end
end
-- 不带预算的预扣（身份缓存还没跟上限额改动）也要记进已有的租约，否则租约会偏多。
if not leased then key_lease_adjust(KEYS[8], ARGV[10], -est) end
return {1, string.format('%.0f', new_bal), pool, epoch}
