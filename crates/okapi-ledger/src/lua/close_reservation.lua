-- Redis cannot roll back a script after an error. Preflight every value and
-- arithmetic result before changing money, deleting the receipt or releasing a slot.
local function close_reservation(balance_key, concurrency_key, lease_key, id, key, actual_raw, expected_pool, expected_epoch)
    local field = 'r:' .. id
    local raw = redis.call('HGET', balance_key, field)
    if not raw then
        if actual_raw then
            -- 账已落 PG，而预扣早被清理：这笔实际花费没法记进预算租约，作废它让下个请求按 PG 重算。
            key_lease_drop(lease_key, key)
            return {0, 'NO_RESERVATION'}
        end
        local balance = redis.call('HGET', balance_key, 'avail') or '0'
        if not ledger_integer(balance, true) then return {0, 'SETTLEMENT_STATE_INVALID'} end
        return {1, '0', balance, 0, 0}
    end
    local receipt = ledger_reservation(raw)
    if not receipt then return {0, 'SETTLEMENT_STATE_INVALID'} end
    if receipt.key ~= key then return {0, 'RESERVATION_CONFLICT'} end
    if expected_pool and expected_pool ~= ledger_decimal(receipt.pool) then return {0, 'RESERVATION_CONFLICT'} end
    local actual = 0
    if actual_raw then
        actual = ledger_integer(actual_raw, false)
        if not actual then return {0, 'INVALID_SETTLEMENT'} end
    end
    local concurrency = ledger_integer(redis.pcall('GET', concurrency_key) or '0', false)
    local balance = ledger_integer(redis.call('HGET', balance_key, receipt.field) or '0', true)
    if not concurrency or not balance then return {0, 'SETTLEMENT_STATE_INVALID'} end
    local epoch = redis.call('HGET', balance_key, 'sub_epoch') or ''
    if epoch ~= '' and not ledger_epoch(epoch) then return {0, 'SETTLEMENT_STATE_INVALID'} end
    if expected_epoch then
        if receipt.epoch and receipt.epoch ~= expected_epoch then return {0, 'RESERVATION_CONFLICT'} end
        if not receipt.epoch then
            if expected_epoch ~= epoch then return {0, 'RESERVATION_CONFLICT'} end
            receipt.epoch = expected_epoch
        end
    end
    local delta = receipt.amount - actual
    local budget_delta = delta
    if receipt.epoch and receipt.epoch ~= epoch then delta = 0 end
    if not ledger_add(balance, delta) then return {0, 'SETTLEMENT_STATE_INVALID'} end
    local delta_raw = ledger_decimal(delta)
    redis.call('HINCRBY', balance_key, receipt.field, delta_raw)
    redis.call('HDEL', balance_key, field)
    key_lease_adjust(lease_key, key, budget_delta)
    -- 并发键挂 3600s TTL、而预扣最长 600s（RESERVATION_TTL_MS）：正常结算时槽一定还在。
    -- 键已过期（sweep 严重滞后）就没有槽可放，不减；`> 0` 守卫保证计数不会被减成负数，
    -- 晚到的结算最多让重建后的计数短暂少 1，在途请求都结算完就归位，不会永久漂移。
    if concurrency > 0 then redis.call('DECR', concurrency_key) end
    return {1, delta_raw, redis.call('HGET', balance_key, receipt.field), receipt.pool, 1}
end
