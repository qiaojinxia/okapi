-- 限额 key 的预算租约：`kb:{uid}` HASH，字段 <api_key_id> = "<remaining_micro>|<until_unix>"。
-- remaining = 限额 − 已结算 − 持久冻结 − 本 key 全部在途预扣，由慢路径持 UserGuard 时按 PG 现值写入；
-- 之后每笔预扣减去预估、结算加回「预估 − 实际」、退款加回预估，与资金改动在同一脚本里完成。
-- 与 clean:{uid} 同时写入、同一条 DEL 作废。租约只会偏少、不会偏多：偏少时快路径退回 PG 重算，
-- 最长 60 秒重写一次，所以不需要另设常驻计数器，也就没有计数漂移要修。
-- 这里读写一律不报错：租约坏了只退回慢路径，绝不能挡住资金结算。
local function key_lease_read(lease_key, api_key)
    if not lease_key then return nil end
    local raw = redis.pcall('HGET', lease_key, api_key)
    if type(raw) ~= 'string' then return nil end
    local left, till = string.match(raw, '^(%-?%d+)|(%d+)$')
    left, till = ledger_integer(left, true), ledger_integer(till, false)
    if not left or not till then return nil end
    return left, till
end
local function key_lease_drop(lease_key, api_key)
    if lease_key then redis.pcall('HDEL', lease_key, api_key) end
end
local function key_lease_adjust(lease_key, api_key, delta)
    local left, till = key_lease_read(lease_key, api_key)
    if not left then return end
    local after = ledger_add(left, delta)
    if after then
        redis.pcall('HSET', lease_key, api_key, ledger_decimal(after) .. '|' .. ledger_decimal(till))
    else
        key_lease_drop(lease_key, api_key)
    end
end
-- 单把 key 的普通在途预扣合计；账目读不懂返回 nil（调用方按状态非法拒绝）。
local function key_reserved(balance_key, target_key)
    local total = 0
    local all = redis.call('HGETALL', balance_key)
    for i = 1, #all, 2 do
        if string.sub(all[i], 1, 2) == 'r:' then
            local receipt = ledger_reservation(all[i + 1])
            if not receipt or receipt.key == '0' then return nil end
            if receipt.key == target_key then
                total = ledger_add(total, receipt.amount)
                if not total then return nil end
            end
        end
    end
    return total
end
