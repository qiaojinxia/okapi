export interface SettingRow {
  key: string
  value: unknown
  is_secret: boolean
  configured: boolean
  /// 后端设置注册表里有没有这个键（没登记的照旧能写，但代码不读它）
  registered?: boolean
  /// 登记的缺省值说明
  default?: string | null
  updated_at: string | null
  published_value?: number
}

/// 系统设置页的页签，顺序即显示顺序（高级设置固定在最后）；也是 `/admin/settings?tab=` 的合法值。
export const SETTINGS_TABS = ['registration', 'payment', 'notice', 'notify', 'smtp', 'privacy', 'compliance', 'timezone', 'display', 'ai', 'egress', 'values'] as const
export type SettingsTab = (typeof SETTINGS_TABS)[number]
/// 有专用表单的页签：高级设置里对应的键给「前往设置」而不是通用编辑器。
export type SettingsSection = 'registration' | 'notice' | 'notify' | 'smtp' | 'privacy' | 'compliance' | 'timezone' | 'display' | 'egress'
export type SettingEditor = 'auto' | 'number' | 'price' | 'percent' | 'epay' | 'stripe' | 'alipay' | 'wechat' | 'limits' | 'ssrf' | 'oauth' | 'oauth_refresh'
export type SettingGroup = 'payment' | 'identity' | 'traffic' | 'security' | 'other'

export const SETTING_GROUPS = [
  { id: 'payment', label: 'admin:settingGroupPayment' },
  { id: 'identity', label: 'admin:settingGroupIdentity' },
  { id: 'traffic', label: 'admin:settingGroupTraffic' },
  { id: 'security', label: 'admin:settingGroupSecurity' },
  { id: 'other', label: 'admin:settingGroupOther' },
] as const

export interface SettingMeta {
  label: string
  description: string
  group: SettingGroup
  editor: SettingEditor
  section?: SettingsSection
}

const CATALOG: Record<string, SettingMeta> = {
  pricing_base_per_1m_micro: { label: 'admin:pricingBase', description: 'admin:pricingBaseDesc', group: 'payment', editor: 'price' },
  aff_percent_bp: { label: 'admin:settingReferral', description: 'admin:settingReferralDesc', group: 'payment', editor: 'percent' },
  checkin_policy: { label: 'admin:checkinTitle', description: 'admin:checkinDesc', group: 'payment', editor: 'auto', section: 'registration' },
  payment_epay: { label: 'admin:settingEpay', description: 'admin:settingEpayDesc', group: 'payment', editor: 'epay' },
  payment_stripe: { label: 'admin:settingStripe', description: 'admin:settingStripeDesc', group: 'payment', editor: 'stripe' },
  payment_alipay: { label: 'admin:settingAlipay', description: 'admin:settingAlipayDesc', group: 'payment', editor: 'alipay' },
  payment_wechat: { label: 'admin:settingWechat', description: 'admin:settingWechatDesc', group: 'payment', editor: 'wechat' },
  oauth_providers: { label: 'admin:settingOAuth', description: 'admin:settingOAuthDesc', group: 'identity', editor: 'oauth' },
  oauth_refresh_policy: { label: 'admin:oauthPolicyTitle', description: 'admin:oauthPolicyDescription', group: 'identity', editor: 'oauth_refresh' },
  notify_channels: { label: 'admin:notify', description: 'admin:settingNotifyDesc', group: 'identity', editor: 'auto', section: 'notify' },
  smtp: { label: 'admin:smtpTitle', description: 'admin:settingSmtpDesc', group: 'identity', editor: 'auto', section: 'smtp' },
  site_url: { label: 'admin:settingSiteUrl', description: 'admin:settingSiteUrlDesc', group: 'identity', editor: 'auto' },
  registration_policy: { label: 'admin:regTitle', description: 'admin:settingRegistrationDesc', group: 'identity', editor: 'auto', section: 'registration' },
  site_notices: { label: 'admin:noticeTitle', description: 'admin:settingNoticeDesc', group: 'identity', editor: 'auto', section: 'notice' },
  playground_presets: { label: 'admin:settingPlaygroundPresets', description: 'admin:settingPlaygroundPresetsDesc', group: 'identity', editor: 'auto' },
  model_rpm_limits: { label: 'admin:settingModelLimits', description: 'admin:settingModelLimitsDesc', group: 'traffic', editor: 'limits' },
  margin_breaker: { label: 'admin:marginBreakerTitle', description: 'admin:settingMarginBreakerDesc', group: 'traffic', editor: 'auto' },
  // 全局默认出口只能经 PUT /admin/egress/default 写（要同事务重排固定分配），通用设置端点拒绝它
  egress_default: { label: 'admin:egressDefaultTitle', description: 'admin:settingEgressDefaultDesc', group: 'traffic', editor: 'auto', section: 'egress' },
  egress_probe_policy: { label: 'admin:egressProbeTitle', description: 'admin:settingEgressProbeDesc', group: 'traffic', editor: 'auto', section: 'egress' },
  channel_probe_policy: { label: 'admin:channelProbeTitle', description: 'admin:settingChannelProbeDesc', group: 'traffic', editor: 'auto' },
  request_policy: { label: 'admin:requestPolicyTitle', description: 'admin:settingRequestPolicyDesc', group: 'traffic', editor: 'auto' },
  channel_balance_policy: { label: 'admin:channelBalanceTitle', description: 'admin:settingChannelBalanceDesc', group: 'traffic', editor: 'auto' },
  mcp_write_enabled: { label: 'admin:settingMcpWrite', description: 'admin:settingMcpWriteDesc', group: 'security', editor: 'auto' },
  web_session_limit: { label: 'admin:settingSessionLimit', description: 'admin:settingSessionLimitDesc', group: 'security', editor: 'number' },
  ssrf_policy: { label: 'admin:settingAccess', description: 'admin:settingAccessDesc', group: 'security', editor: 'ssrf' },
  record_ip_log: { label: 'admin:recordIpLog', description: 'admin:recordIpLogHint', group: 'security', editor: 'auto', section: 'privacy' },
  conversation_archive: { label: 'admin:archiveTitle', description: 'admin:archiveDesc', group: 'security', editor: 'auto', section: 'privacy' },
  content_filter: { label: 'admin:contentFilterTitle', description: 'admin:contentFilterDesc', group: 'security', editor: 'auto', section: 'compliance' },
  reporting_timezone: { label: 'analytics:tzTitle', description: 'analytics:tzDesc', group: 'other', editor: 'auto', section: 'timezone' },
  money_decimal_places: { label: 'admin:moneyDecimalsTitle', description: 'admin:moneyDecimalsDesc', group: 'other', editor: 'number', section: 'display' },
}

export function settingMeta(key: string): SettingMeta {
  if (Object.hasOwn(CATALOG, key)) return CATALOG[key]
  if (key.startsWith('epay_key_')) return {
    label: 'admin:settingPaymentKey', description: 'admin:settingPaymentKeyDesc', group: 'payment', editor: 'auto',
  }
  return { label: '', description: 'admin:settingOtherDesc', group: 'other', editor: 'auto' }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SECRET_FIELD_SEGMENTS = new Set([
  'key',
  'secret',
  'password',
  'passwd',
  'token',
  'credential',
  'credentials',
  'webhook',
])

function isSecretKeyName(key: string): boolean {
  return key.toLowerCase().split(/[_.-]/).some((segment) => SECRET_FIELD_SEGMENTS.has(segment))
}

// 未知对象/数组不序列化到列表或 title 属性；分段规则与后端 `manage/settings.rs` 保持一致。
export function containsSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSecret)
  if (!isRecord(value)) return false
  return Object.entries(value).some(([key, item]) =>
    isSecretKeyName(key) || containsSecret(item),
  )
}

// 十进制文本精确转为整数单位，不把空输入和格式错误悄悄写成 0。
export function scaledInteger(text: string, places: number): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim())
  if (!match || (match[2]?.length ?? 0) > places) return null
  const n = Number(match[1] + (match[2] ?? '').padEnd(places, '0'))
  return Number.isSafeInteger(n) ? n : null
}

export function decimalText(value: unknown, scale = 1): string {
  return typeof value === 'number' ? String(value / scale) : ''
}
