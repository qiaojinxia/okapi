import { useSyncExternalStore } from 'react'
import { getMoneyDecimalPlaces, subscribeMoneyDecimalPlaces } from '@/lib/money'

/// 订阅后台配置的金额小数位数（0–6，默认 2）；设置保存或 /api/me 同步后触发当前组件重渲染。
export function useMoneyDecimalPlaces(): number {
  return useSyncExternalStore(
    subscribeMoneyDecimalPlaces,
    getMoneyDecimalPlaces,
    getMoneyDecimalPlaces,
  )
}
