import { useMutation, useQuery } from '@tanstack/react-query'
import { useLayoutEffect, useMemo, useState } from 'react'
import { Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { useConfirm } from '@/components/ui/confirm'
import { GuidedSummaryCard } from '@/components/ui/guided-workspace'
import { WorkspacePanel } from '@/components/ui/workspace-panel'
import { ErrorState } from '@/components/ui/state'
import { describeError } from '@/lib/i18n'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { proxyGroupOptions } from './options'
import type { ImportResult } from './types'

const SCHEMES = ['socks5h', 'socks5', 'http', 'https'] as const

function parseCap(raw: string): number | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : undefined
}

/// 批量导入代理：每行一个，兼容完整 URL 与代理商常给的三种写法；同一地址（协议 + 主机 + 端口 + 用户名）
/// 已存在的跳过。可选直接加进某个代理组（固定分配组当场给排队的 key 分配）。导入结果逐行列出。
interface ImportProps {
  active: boolean
  draftGroup?: string
  onDirtyChange: (dirty: boolean) => void
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onDone: (group: string) => void
}

function reviewLines(text: string, scheme: string) {
  const seen = new Set<string>()
  return text.split('\n').flatMap((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return []
    const vendor = /^([^:@/\s]+):(\d+):([^:]*):/.exec(line)
    let issue: 'invalid' | 'duplicate' | undefined
    try {
      const url = vendor ? `${scheme}://${encodeURIComponent(vendor[3])}@${vendor[1]}:${vendor[2]}`
        : line.includes('://') ? line : `${scheme}://${line}`
      const parsed = new URL(url)
      const id = JSON.stringify([parsed.protocol, parsed.host, decodeURIComponent(parsed.username)])
      if (!SCHEMES.some(s => parsed.protocol === `${s}:`) || !parsed.hostname || !/:\d+\/?$/.test(url) || parsed.search || parsed.hash) issue = 'invalid'
      else if (seen.has(id)) issue = 'duplicate'
      else seen.add(id)
    } catch { issue = 'invalid' }
    return [{ line: index + 1, issue }]
  })
}

export function ImportWorkspace({ active, draftGroup, onDirtyChange, onBusyChange, onClose, onDone }: ImportProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [text, setText] = useState('')
  const [scheme, setScheme] = useState<(typeof SCHEMES)[number]>('socks5h')
  const [prefix, setPrefix] = useState('')
  const [cap, setCap] = useState('')
  const [concurrencyRaw, setConcurrencyRaw] = useState('')
  const [group, setGroup] = useState('')
  const [result, setResult] = useState<ImportResult | null>(null)
  const groups = useQuery({ ...proxyGroupOptions(), enabled: active })
  const maxKeys = parseCap(cap)
  const concurrency = parseCap(concurrencyRaw)
  const rows = useMemo(() => reviewLines(text, scheme), [text, scheme])
  const lines = rows.length
  const conflicts = group !== '' && group === draftGroup
  const settings = JSON.stringify([scheme, prefix, cap, concurrencyRaw, group])
  const [savedSettings, setSavedSettings] = useState(settings)
  const dirty = !!text.trim() || settings !== savedSettings
  useLayoutEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const close = () => {
    if (!dirty) return onClose()
    confirm({ title: t('common:unsavedLeaveTitle'), description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'), onConfirm: onClose })
  }

  const save = useMutation({
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: () =>
      apiFetch<ImportResult>('/admin/proxies/import', {
        method: 'POST',
        body: {
          text,
          default_scheme: scheme,
          ...(prefix.trim() === '' ? {} : { name_prefix: prefix.trim() }),
          ...(maxKeys ? { max_keys: maxKeys } : {}),
          ...(concurrency ? { max_concurrency: concurrency } : {}),
          ...(group === '' ? {} : { group_code: group }),
        },
      }),
    onSuccess: (r) => {
      setResult(r)
      setText('')
      setSavedSettings(settings)
      onDone(group)
      if (r.assignment && r.assignment.unassigned > 0) {
        toast.warning(t('admin:egressUnassignedWarn', { n: r.assignment.unassigned }))
      } else {
        toast.success(t('admin:proxyImportDone', { created: r.created.length, skipped: r.skipped.length }))
      }
    },
  })

  const issues = rows.filter(r => r.issue)
  const receipt = result && [
    ...result.created.map(item => ({ line: item.line, label: item.url_masked, ok: true })),
    ...result.skipped.map(item => ({ line: item.line, label: t(item.reason === 'duplicate' ? 'admin:proxyImportDuplicate' : 'admin:proxyImportInvalid'), ok: false })),
  ].sort((a, b) => a.line - b.line)
  return (
    <WorkspacePanel id="proxy-import" labelledBy="proxy-tabs-import" dataSlot="proxy-import-workspace" active={active}
      icon={<Upload aria-hidden className="mt-1 size-5 text-primary-ink" />} onEscape={save.isPending ? undefined : close}
      title={t('admin:proxyImport')} description={t('admin:proxyImportDesc')} wideAside
      hint={conflicts ? t('admin:workspaceProxyConflict') : lines > 1000 ? t('admin:workspaceProxyLimit') : dirty ? t('admin:regUnsaved') : undefined}
      aside={<GuidedSummaryCard title={t(result ? 'admin:proxyImportResult' : 'admin:workspaceProxyReview')} className="[overflow-wrap:anywhere]">
        {result && receipt ? <>
          <div role="status" className="flex flex-wrap gap-2 text-xs">
            <Badge variant="success">{t('admin:proxyImportCreated', { n: result.created.length })}</Badge>
            <Badge variant={result.skipped.length ? 'warning' : 'muted'}>{t('admin:proxyImportSkipped', { n: result.skipped.length })}</Badge>
          </div>
          {result.assignment && <p className="text-xs leading-5 text-muted-foreground">{t('admin:workspaceProxyReport', { ...result.assignment })}</p>}
          <ul className="divide-y divide-border text-xs leading-5">
            {receipt.map(item => <li key={item.line} className={item.ok ? 'py-2 text-success-ink' : 'py-2 text-warning-ink'}>
              {t('admin:proxyImportLine', { n: item.line })}：{item.label}
            </li>)}
          </ul>
        </> : <>
          <p className="text-lg font-semibold tabular-nums">{t('admin:workspaceProxyCount', { n: lines })}</p>
          <p className="text-xs leading-5 text-muted-foreground">{t('admin:workspaceProxyHint')}</p>
          {lines > 0 && !issues.length && <Badge variant="success" className="self-start">{t('admin:workspaceProxyReady')}</Badge>}
          {issues.length > 0 && <ul className="divide-y divide-border text-xs leading-5 text-warning-ink">
            {issues.slice(0, 1000).map(item => <li key={item.line} className="py-2">
              {t('admin:proxyImportLine', { n: item.line })}：{t(item.issue === 'duplicate' ? 'admin:workspaceProxySeen' : 'admin:workspaceProxyCheck')}
            </li>)}
          </ul>}
        </>}
      </GuidedSummaryCard>}
      footer={<>
        <Button variant="ghost" disabled={save.isPending} onClick={close}>{t('common:close')}</Button>
        <Button loading={save.isPending} disabled={conflicts || lines === 0 || lines > 1000 || maxKeys === undefined || concurrency === undefined ||
          (!!group && !groups.data?.some(g => g.code === group))} onClick={() => save.mutate()}>
          {t('admin:proxyImportSubmit', { n: lines })}
        </Button>
      </>}
    >
      {dialog}
      <fieldset disabled={save.isPending} className="form-sections @container/import min-w-0 [overflow-wrap:anywhere]" onChange={() => setResult(null)}>
      <FieldGroup title={t('admin:proxyImportLines')} hint={t('admin:proxyImportFormats')}>
        <Textarea
          id="px-import" aria-label={t('admin:proxyImportLines')} autoComplete="off"
          rows={10}
          className="font-mono text-base md:text-xs"
          spellCheck={false}
          value={text}
          placeholder={'socks5h://user:pass@1.2.3.4:1080\n1.2.3.4:1080:user:pass\nuser:pass@1.2.3.4:1080\n1.2.3.4:1080'}
          onChange={event => setText(event.target.value)}
        />
        <Field label={t('admin:proxyImportScheme')} htmlFor="px-import-scheme" hint={t('admin:proxyImportSchemeHint')}>
          <Select
            id="px-import-scheme"
            className="w-40"
            value={scheme}
            onChange={(v) => setScheme(v as (typeof SCHEMES)[number])}
            options={SCHEMES.map((s) => ({ value: s, label: s }))}
          />
        </Field>
      </FieldGroup>

      <FieldGroup title={t('admin:proxyImportDefaults')}>
        <div className="grid min-w-0 gap-3 @min-[30rem]/import:grid-cols-3">
          <Field label={t('admin:proxyImportPrefix')} htmlFor="px-import-prefix" hint={t('admin:proxyImportPrefixHint')}>
            <Input id="px-import-prefix" value={prefix} maxLength={100} onChange={(e) => setPrefix(e.target.value)} />
          </Field>
          <Field
            label={t('admin:proxyMaxKeys')}
            htmlFor="px-import-cap"
            error={maxKeys === undefined ? t('errors:bad_request', { param: 'max_keys' }) : undefined}
          >
            <Input id="px-import-cap" inputMode="numeric" value={cap}
              placeholder={t('admin:channelLimitUnlimited')} onChange={(e) => setCap(e.target.value)} />
          </Field>
          <Field
            label={t('admin:proxyMaxConcurrency')}
            htmlFor="px-import-concurrency"
            error={concurrency === undefined ? t('errors:bad_request', { param: 'max_concurrency' }) : undefined}
          >
            <Input id="px-import-concurrency" inputMode="numeric" value={concurrencyRaw}
              placeholder={t('admin:channelLimitUnlimited')} onChange={(e) => setConcurrencyRaw(e.target.value)} />
          </Field>
        </div>
        <Field label={t('admin:proxyImportGroup')} htmlFor="px-import-group" hint={t('admin:proxyImportGroupHint')}>
          <Select
            id="px-import-group"
            className="w-full max-w-64"
            value={group}
            placeholder={t('admin:proxyImportNoGroup')}
            onChange={setGroup}
            options={(groups.data ?? []).map(g => ({ value: g.code, label: `${g.name} (${g.code})` }))}
          />
        </Field>
        {groups.isError && <ErrorState message={describeError(groups.error)} onRetry={() => void groups.refetch()} />}
      </FieldGroup>
      </fieldset>
    </WorkspacePanel>
  )
}
