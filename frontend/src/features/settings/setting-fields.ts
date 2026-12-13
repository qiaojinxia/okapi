import { isRecord, scaledInteger } from './setting-catalog'

export interface SettingField {
  key: string
  label: string
  kind?: 'secret' | 'secret_textarea' | 'url' | 'rate' | 'select'
  optional?: boolean
  placeholder?: string
  options?: { value: string; label: string }[]
}

export const EPAY_FIELDS: SettingField[] = [
  { key: 'gateway_url', label: 'admin:settingGatewayUrl', kind: 'url', placeholder: 'https://pay.example.com/submit.php' },
  { key: 'pid', label: 'admin:settingMerchantId' },
  { key: 'key', label: 'admin:settingMerchantKey', kind: 'secret' },
  { key: 'usd_to_cny_milli', label: 'admin:settingExchangeRate', kind: 'rate', optional: true, placeholder: '7' },
]
export const STRIPE_FIELDS: SettingField[] = [
  { key: 'secret_key', label: 'admin:settingStripeKey', kind: 'secret' },
  { key: 'webhook_secret', label: 'admin:settingWebhookSecret', kind: 'secret' },
  { key: 'api_base', label: 'admin:settingApiBase', kind: 'url', optional: true, placeholder: 'https://api.stripe.com' },
]
export const ALIPAY_FIELDS: SettingField[] = [
  { key: 'app_id', label: 'admin:settingAlipayAppId', placeholder: '2021000...' },
  {
    key: 'product',
    label: 'admin:settingAlipayProduct',
    kind: 'select',
    optional: true,
    options: [
      { value: 'page', label: 'admin:settingAlipayProductPage' },
      { value: 'f2f', label: 'admin:settingAlipayProductF2f' },
    ],
  },
  { key: 'private_key', label: 'admin:settingAlipayPrivateKey', kind: 'secret_textarea', placeholder: '-----BEGIN PRIVATE KEY-----' },
  { key: 'alipay_public_key', label: 'admin:settingAlipayPublicKey', kind: 'secret_textarea', placeholder: '-----BEGIN PUBLIC KEY-----' },
  { key: 'gateway_url', label: 'admin:settingGatewayUrl', kind: 'url', optional: true, placeholder: 'https://openapi.alipay.com/gateway.do' },
  { key: 'usd_to_cny_milli', label: 'admin:settingExchangeRate', kind: 'rate', optional: true, placeholder: '7' },
]
export const WECHAT_FIELDS: SettingField[] = [
  { key: 'mchid', label: 'admin:settingWechatMchid', placeholder: '1900000109' },
  { key: 'appid', label: 'admin:settingWechatAppId', placeholder: 'wx...' },
  { key: 'serial_no', label: 'admin:settingWechatSerialNo', placeholder: '1DDE55AD...' },
  { key: 'api_v3_key', label: 'admin:settingWechatApiV3Key', kind: 'secret' },
  { key: 'private_key', label: 'admin:settingWechatPrivateKey', kind: 'secret_textarea', placeholder: '-----BEGIN PRIVATE KEY-----' },
  { key: 'platform_serial', label: 'admin:settingWechatPlatformSerial', optional: true, placeholder: 'PUB_KEY_ID_...' },
  { key: 'platform_public_key', label: 'admin:settingWechatPlatformPublicKey', kind: 'secret_textarea', placeholder: '-----BEGIN PUBLIC KEY----- / -----BEGIN CERTIFICATE-----' },
  { key: 'api_base', label: 'admin:settingApiBase', kind: 'url', optional: true, placeholder: 'https://api.mch.weixin.qq.com' },
  { key: 'usd_to_cny_milli', label: 'admin:settingExchangeRate', kind: 'rate', optional: true, placeholder: '7' },
]
export const OAUTH_FIELDS: SettingField[] = [
  { key: 'code', label: 'admin:settingProviderCode', placeholder: 'github / discord / linuxdo' },
  { key: 'client_id', label: 'admin:settingClientId' },
  { key: 'client_secret', label: 'admin:settingClientSecret', kind: 'secret' },
]
export const OAUTH_OPTIONAL_FIELDS: SettingField[] = [
  { key: 'authorize_url', label: 'admin:settingAuthorizeUrl', kind: 'url', optional: true },
  { key: 'token_url', label: 'admin:settingTokenUrl', kind: 'url', optional: true },
  { key: 'userinfo_url', label: 'admin:settingUserinfoUrl', kind: 'url', optional: true },
  { key: 'scopes', label: 'admin:settingScopes', optional: true },
  { key: 'subject_field', label: 'admin:settingSubjectField', optional: true },
  { key: 'display_field', label: 'admin:settingDisplayField', optional: true },
]

export function fieldText(value: unknown, field: SettingField): string {
  if (field.kind === 'rate' && typeof value === 'number') return String(value / 1000)
  if (field.kind === 'select' && (value === undefined || value === null || value === '')) {
    return field.options?.[0]?.value ?? ''
  }
  return value === undefined || value === null ? '' : String(value)
}

export function initialFields(value: unknown, fields: SettingField[]): Record<string, unknown> {
  const obj = isRecord(value) ? value : {}
  return { ...obj, ...Object.fromEntries(fields.map((field) => [field.key, fieldText(obj[field.key], field)])) }
}

export type FormError = { key: string; field?: string }
export function validUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return ['https:', 'http:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password
  } catch { return false }
}

export function parseFields(draft: Record<string, unknown>, fields: SettingField[]): { value: Record<string, unknown>; error?: FormError } {
  const value = { ...draft }
  for (const field of fields) {
    const raw = String(draft[field.key] ?? '')
    if (raw.trim() === '') {
      if (!field.optional) return { value, error: { key: 'admin:settingRequired', field: field.label } }
      delete value[field.key]
    } else if (field.kind === 'rate') {
      const n = scaledInteger(raw, 3)
      if (n === null || n <= 0) return { value, error: { key: 'admin:settingInvalidRate' } }
      value[field.key] = n
    } else if (field.kind === 'select') {
      const chosen = raw.trim()
      if (field.options && !field.options.some((opt) => opt.value === chosen)) {
        return { value, error: { key: 'admin:settingRequired', field: field.label } }
      }
      value[field.key] = chosen
    } else {
      if (field.kind === 'url' && !validUrl(raw.trim())) return { value, error: { key: 'admin:settingInvalidUrl', field: field.label } }
      value[field.key] = field.kind === 'secret' ? raw : raw.trim()
    }
  }
  return { value }
}
