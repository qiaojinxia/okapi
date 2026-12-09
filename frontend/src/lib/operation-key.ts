/// 一次花钱操作的幂等键（`Idempotency-Key` 头）：同一次操作的重复提交（双击、超时后重发）共用它，后端只动一次钱。
/// `crypto.randomUUID` 只在安全上下文里有（站点按 IP 走 http 时没有），`getRandomValues` 到处都有。
export function newOperationKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
