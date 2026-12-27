-- key_reserved_sum：在 Redis 侧汇总单把 api_key_id 的普通在途预扣，
-- 避免持久冻结的额度检查把整张 bal:{uid} 哈希表拖过网络（O(K) 网络传输 → O(1) 标量返回）。
-- KEYS[1] bal:{uid}
-- ARGV[1] target_api_key_id（字符串比较，覆盖 > 2^53 的 PG bigint）
local target_key = ARGV[1] or ''
if not ledger_key(target_key) or target_key == '0' then
    return {0, 'INVALID_RESERVATION'}
end
local total = key_reserved(KEYS[1], target_key)
if not total then return {0, 'ADMISSION_STATE_INVALID'} end
return {1, ledger_decimal(total)}
