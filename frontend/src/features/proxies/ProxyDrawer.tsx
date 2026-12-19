import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { apiFetch } from '@/lib/api'
import { ProbeSummary } from './ProbeSummary'
import type { ProbeResult, ProxyRow, ReconcileReport } from './types'

const URL_PATTERN = /^(https?|socks5h?):\/\/[^\s/]+\/?$/i
const SCHEMES = ['socks5h', 'socks5', 'http', 'https'] as const
type Scheme = (typeof SCHEMES)[number]

/// 地址栏可只填 `[用户:密码@]主机:端口`，协议取下拉框；自带 `scheme://` 时以自带的为准。
function composeUrl(scheme: Scheme, raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('://')) return trimmed
  return `${scheme}://${trimmed}`
}

interface AddressInputProps extends Pick<React.AriaAttributes, 'aria-describedby' | 'aria-invalid'> {
  id: string
  scheme: Scheme
  value: string
  placeholder: string
  onChange: (scheme: Scheme, address: string) => void
  children: React.ReactNode
}

function AddressInput({ scheme, value, onChange, children, ...input }: AddressInputProps) {
  const { t } = useTranslation()
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[8rem_minmax(0,1fr)_auto]">
      <Select
        id="px-scheme"
        aria-label={t('admin:proxyScheme')}
        className="min-w-0 max-sm:col-span-full max-md:[&_select]:h-11"
        value={scheme}
        onChange={(next) => {
          const raw = URL_PATTERN.test(value.trim()) ? value.replace(/^(\s*)[^:]+:/, `$1${next}:`) : value
          onChange(next as Scheme, raw)
        }}
        options={SCHEMES.map((s) => ({ value: s, label: s }))}
      />
      <Input
        {...input}
        className="min-w-0 font-mono text-base max-md:h-11 md:text-sm"
        type="text"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => {
          const next = e.target.value
          const prefix = next.trimStart().toLowerCase()
          const typed = SCHEMES.find((s) => prefix.startsWith(`${s}://`))
          onChange(typed ?? scheme, next)
        }}
      />
      {children}
    </div>
  )
}

function parseCap(raw: string): number | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : undefined
}

/// 代理抽屉：新建与编辑共用。
///
/// 地址含认证信息：编辑时不回显（后端只给掩码），留空 = 保持原地址；填了就整条替换，
/// 熔断与上次测试结果随之清掉（那些事实属于旧地址）。保存前可先「测试」一次：
/// 不落库，直接看出口 IP 与延迟，免得把一个打不通的地址绑到渠道上。
export function ProxyDrawer({
  proxy,
  onClose,
  onDone,
}: {
  proxy: ProxyRow | undefined
  onClose: () => void
  onDone: (report?: ReconcileReport) => void
}) {
  const { t } = useTranslation()
  const isEdit = proxy !== undefined
  const [name, setName] = useState(proxy?.name ?? '')
  const [scheme, setScheme] = useState<Scheme>(
    SCHEMES.find((s) => s === proxy?.scheme) ?? 'socks5h',
  )
  const [address, setAddress] = useState('')
  const url = composeUrl(scheme, address)
  const [cap, setCap] = useState(proxy?.max_keys == null ? '' : String(proxy.max_keys))
  const [concurrencyRaw, setConcurrencyRaw] = useState(
    proxy?.max_concurrency == null ? '' : String(proxy.max_concurrency),
  )
  const concurrency = parseCap(concurrencyRaw)
  const [note, setNote] = useState(proxy?.note ?? '')
  const [enabled, setEnabled] = useState((proxy?.status ?? 1) === 1)
  const maxKeys = parseCap(cap)
  // 新建时空着只禁用保存、不报错：还没填就标红没有意义
  const urlValid = url === '' || URL_PATTERN.test(url)
  const urlReady = url === '' ? isEdit : urlValid

  const test = useMutation({
    mutationFn: () => apiFetch<ProbeResult>('/admin/proxies/test', { method: 'POST', body: { url } }),
    gcTime: 0,
  })

  const save = useMutation({
    mutationFn: () =>
      isEdit
        ? apiFetch<{ assignment?: ReconcileReport }>(`/admin/proxies/${proxy.id}`, {
            method: 'PATCH',
            body: {
              name: name.trim(),
              ...(url === '' ? {} : { url }),
              max_keys: maxKeys ?? null,
              max_concurrency: concurrency ?? null,
              note: note.trim() === '' ? null : note.trim(),
              status: enabled ? 1 : 2,
            },
          })
        : apiFetch<{ assignment?: ReconcileReport }>('/admin/proxies', {
            method: 'POST',
            body: {
              ...(name.trim() === '' ? {} : { name: name.trim() }),
              url,
              max_keys: maxKeys ?? undefined,
              max_concurrency: concurrency ?? undefined,
              note: note.trim() === '' ? undefined : note.trim(),
              status: enabled ? 1 : 2,
            },
          }),
    onSuccess: (r) => {
      onDone(r.assignment)
      onClose()
    },
  })

  const snapshot = JSON.stringify([name, scheme, address, cap, concurrencyRaw, note, enabled])
  const [original] = useState(snapshot)
  return (
    <Drawer
      presentation="standard" dirty={snapshot !== original} busy={save.isPending}
      onClose={onClose}
      title={isEdit ? t('admin:proxyEdit', { name: proxy.name }) : t('admin:proxyCreate')}
      description={t('admin:proxyDrawerDesc')}
      footer={requestClose =>
        <>
          <Button variant="ghost" disabled={save.isPending} onClick={requestClose}>
            {t('common:cancel')}
          </Button>
          <Button
            disabled={!urlReady || maxKeys === undefined || concurrency === undefined
              || (isEdit && name.trim() === '') || save.isPending}
            onClick={() => save.mutate()}
          >
            {t('common:save')}
          </Button>
        </>
      }
    >
      <FieldGroup title={t('common:basicInfo')}>
        <Field label={t('admin:proxyName')} htmlFor="px-name" hint={isEdit ? undefined : t('admin:proxyNameHint')}>
          <Input id="px-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field
          label={t('admin:proxyUrlLabel')}
          htmlFor="px-url"
          hint={isEdit ? t('admin:proxyUrlKeepHint', { current: proxy.url_masked }) : t('admin:proxyUrlFormatHint')}
          error={!urlValid ? t('errors:bad_request', { param: 'url' }) : undefined}
        >
          <AddressInput
            id="px-url"
            scheme={scheme}
            value={address}
            placeholder={isEdit ? t('admin:proxyUrlKeepPlaceholder') : 'user:pass@1.2.3.4:1080'}
            onChange={(nextScheme, raw) => {
              setScheme(nextScheme)
              setAddress(raw)
              test.reset()
            }}
          >
            <Button
              variant="outline"
              className="max-md:min-h-11"
              disabled={url === '' || !urlValid}
              loading={test.isPending}
              onClick={() => test.mutate()}
            >
              {t('admin:proxyTest')}
            </Button>
          </AddressInput>
        </Field>
        {test.data && <ProbeSummary result={test.data} />}
        {scheme.startsWith('socks') && (
          <p role="note" className="text-xs text-muted-foreground">{t('admin:proxySocksDnsHint')}</p>
        )}
      </FieldGroup>

      <FieldGroup title={t('admin:proxyCapacity')}>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-4">
          <Field
            label={t('admin:proxyMaxKeys')}
            htmlFor="px-cap"
            hint={t('admin:proxyCapacityHint')}
            error={maxKeys === undefined ? t('errors:bad_request', { param: 'max_keys' }) : undefined}
          >
            <Input
              id="px-cap"
              inputMode="numeric"
              value={cap}
              placeholder={t('admin:channelLimitUnlimited')}
              aria-invalid={maxKeys === undefined}
              onChange={(e) => setCap(e.target.value)}
            />
          </Field>
          <Field
            label={t('admin:proxyMaxConcurrency')}
            htmlFor="px-concurrency"
            hint={t('admin:proxyMaxConcurrencyHint')}
            error={concurrency === undefined ? t('errors:bad_request', { param: 'max_concurrency' }) : undefined}
          >
            <Input
              id="px-concurrency"
              inputMode="numeric"
              value={concurrencyRaw}
              placeholder={t('admin:channelLimitUnlimited')}
              aria-invalid={concurrency === undefined}
              onChange={(e) => setConcurrencyRaw(e.target.value)}
            />
          </Field>
        </div>
      </FieldGroup>

      <FieldGroup title={t('common:description')}>
        <Field label={t('admin:proxyNote')} htmlFor="px-note">
          <Input id="px-note" value={note} maxLength={255} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Switch
          label={t('common:enabled')}
          description={t('admin:proxyEnabledHint')}
          checked={enabled}
          onChange={setEnabled}
        />
      </FieldGroup>
    </Drawer>
  )
}
