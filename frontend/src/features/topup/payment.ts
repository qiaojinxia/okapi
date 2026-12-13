/// 下单响应（`/api/me/topup` 与 `/api/me/subscriptions/checkout` 同形）。
export interface TopupResp {
  order_no: string
  gateway: string
  pay_url: string | null
  params?: Record<string, string>
  qr_code?: string | null
  currency?: string
  pay_amount?: string
}

export type OnlineGateway = 'epay' | 'stripe' | 'alipay' | 'wechat'

export const DEFAULT_ONLINE_GATEWAYS: readonly OnlineGateway[] = ['epay', 'stripe', 'alipay', 'wechat']

/// 按后端 `/api/me` 公布的已配置网关过滤；若未配置或旧桩未返回该字段，保留全量选项供选择。
export function resolveOnlineGateways(configured?: string[]): OnlineGateway[] {
  if (!Array.isArray(configured) || configured.length === 0) {
    return [...DEFAULT_ONLINE_GATEWAYS]
  }
  const known = new Set<string>(DEFAULT_ONLINE_GATEWAYS)
  const filtered = configured.filter((g): g is OnlineGateway => known.has(g))
  return filtered.length > 0 ? filtered : [...DEFAULT_ONLINE_GATEWAYS]
}

/// 支付地址只认 http(s)。它来自网关配置 / 支付服务商的应答，被误配或被改写成 `javascript:` 之类时，
/// 直接赋给 `location.href`（或当表单 action）会在本站源下执行脚本。
export function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url, window.location.href)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/// 扫码链接允许 `weixin://`（微信 Native）与 `https://`（支付宝当面付）。
export function isQrPayUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'weixin:' || protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/// epay 与支付宝电脑网站支付要求以表单 POST 带签名参数跳转；Stripe 直接跳 checkout url。
/// 返回是否真的发起了跳转：没有地址、或地址不是 http(s) 时什么都不做，由调用方给出提示。
export function gotoPayment(resp: TopupResp): boolean {
  if (resp.pay_url === null || !isHttpUrl(resp.pay_url)) return false
  if (resp.params === undefined) {
    window.location.href = resp.pay_url
    return true
  }
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = resp.pay_url
  for (const [name, value] of Object.entries(resp.params)) {
    const field = document.createElement('input')
    field.type = 'hidden'
    field.name = name
    field.value = value
    form.append(field)
  }
  document.body.append(form)
  form.submit()
  return true
}
