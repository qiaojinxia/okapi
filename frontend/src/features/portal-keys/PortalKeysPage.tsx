import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { BookOpen, FlaskConical, KeyRound, Plus, RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ListState } from '@/components/ui/list-state'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { Select } from '@/components/ui/select'
import { EmptyState } from '@/components/ui/state'
import { TagInput } from '@/components/ui/tag-input'
import { toast } from '@/components/ui/toast'
import { useGuide } from '@/features/portal-guide/guide-state'
import { useMe } from '@/hooks/use-auth'
import { useDebounced } from '@/hooks/use-debounced'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { ApiError, apiFetch } from '@/lib/api'
import { API_KEY_SCOPES } from '@/lib/contracts.gen'
import { describeError } from '@/lib/i18n'
import { formatRatio } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { fetchMyKeys, type MyKey } from './api'
import { emptyKeyLimits, KeyLimitsFields, keyLimitsError, keyQuotaMicro, keyQuotaText, KeyQuotaField, type KeyLimitsDraft } from './KeyLimitsFields'
import { KeyTable } from './KeyTable'
import { KeyUsageDrawer } from './KeyUsageDrawer'

const route = getRouteApi('/portal/keys')

interface SelectableGroup {
  code: string
  ratio: string
  description: string | null
}

type Editor = { mode: 'create' } | { mode: 'edit' | 'quota'; key: MyKey }

function initialLimits(key?: MyKey): KeyLimitsDraft {
  return key ? {
    expires: key.expires_at ? dayjs(key.expires_at).format('YYYY-MM-DDTHH:mm:ss') : '',
    quota: keyQuotaText(key.quota_micro),
    models: key.model_allowlist ?? [],
  } : emptyKeyLimits()
}

function searchTerm(value: string) {
  // A pasted credential must never reach the query cache or URL beyond its public prefix.
  const token = value.match(/sk-okapi-[^\s]+/i)
  return token ? token[0].slice(0, 16) : value
}

export function PortalKeysPage() {
  const { t } = useTranslation()
  const { create: startCreating } = route.useSearch()
  const navigate = route.useNavigate()
  const queryClient = useQueryClient()
  const me = useMe()
  const [editor, setEditor] = useState<Editor | null>(null)
  const [usageKeyId, setUsageKeyId] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [limits, setLimits] = useState<KeyLimitsDraft>(emptyKeyLimits)
  const [group, setGroup] = useState('')
  const [ips, setIps] = useState<string[]>([])
  const [scopes, setScopes] = useState<string[]>([])
  const [minted, setMinted] = useState<{ id: number; name: string; api_key: string; copy_available?: boolean } | null>(null)
  const [sessionMsg, setSessionMsg] = useState<string | null>(null)
  const [keyQuery, setKeyQuery] = useState('')
  const { confirm, dialog } = useConfirm()
  const guide = useGuide()
  const noWebSession = me.data?.has_web_session === false
  const q = useDebounced(keyQuery.trim(), 220)
  const typing = q !== keyQuery.trim()
  const { query: keys, pager, rows } = usePagedQuery({
    queryKey: page => qk.keysPage(page, q),
    queryFn: page => fetchMyKeys(page, q),
    enabled: !typing,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  })
  const changing = typing || keys.isPlaceholderData
  const total = changing ? undefined : keys.data?.total
  const search = (value: string) => {
    setKeyQuery(searchTerm(value))
    if (pager.offset) pager.onOffset(0)
  }
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.keys })
  const groups = useQuery({
    queryKey: qk.myGroups,
    queryFn: () => apiFetch<{ current: string; data: SelectableGroup[] }>('/api/me/groups'),
    staleTime: 60_000,
  })
  const selectable = groups.data?.data ?? []
  const editing = editor && editor.mode !== 'create' ? editor.key : undefined
  const quick = editor?.mode === 'quota'
  const restricted = me.data?.key_limits?.restricted === true && (!me.data.has_web_session || (me.data.wallet_user_id ?? me.data.user_id) !== me.data.user_id)
  const quotaSupported = keys.data?.key_limits_supported === true
  const used = rows.find(k => k.id === editing?.id)?.used_micro ?? editing?.used_micro
  const limitsError = restricted && editing && !quick ? null : keyLimitsError(limits)
  const editorDirty = editor !== null && (
    draft !== (editing?.name ?? '') || group !== (editing?.group_override ?? '')
    || JSON.stringify(ips) !== JSON.stringify(editing?.ip_allowlist ?? [])
    || JSON.stringify(scopes) !== JSON.stringify(editing?.scopes ?? [])
    || JSON.stringify(limits) !== JSON.stringify(initialLimits(editing))
  )
  const openEditor = (key?: MyKey, quotaOnly = false) => {
    setEditor(key ? { mode: quotaOnly ? 'quota' : 'edit', key } : { mode: 'create' })
    setDraft(key?.name ?? '')
    setGroup(key?.group_override ?? '')
    setIps(key?.ip_allowlist ?? [])
    setScopes(key?.scopes ?? [])
    const initial = initialLimits(key)
    setLimits(quotaOnly ? { ...emptyKeyLimits(), quota: initial.quota } : initial)
  }
  useEffect(() => {
    if (!startCreating || !me.data) return
    if (me.data.has_web_session) openEditor()
    void navigate({ search: prev => ({ ...prev, create: undefined }), replace: true, resetScroll: false })
  }, [startCreating, me.data, navigate])

  const create = useMutation({
    mutationFn: (arg: { name: string; group: string; ips: string[]; scopes: string[]; restrictions: Record<string, unknown> }) =>
      apiFetch<{ key_id: number; api_key: string; copy_available?: boolean }>('/auth/keys', {
        method: 'POST',
        body: {
          ...arg.restrictions,
          name: arg.name,
          group_code: arg.group === '' ? undefined : arg.group,
          ip_allowlist: arg.ips.length === 0 ? undefined : arg.ips,
          scopes: arg.scopes.length === 0 ? undefined : arg.scopes,
        },
      }),
    onSuccess: (r, arg) => {
      setMinted({ id: r.key_id, name: arg.name, api_key: r.api_key, copy_available: r.copy_available })
      setEditor(null)
      setSessionMsg(null)
      invalidate()
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) {
        setEditor(null)
        setSessionMsg(t('portal:keysSessionRequired'))
        return
      }
      toast.error(describeError(err))
    },
  })
  const patch = useMutation({
    mutationFn: (arg: { id: number; body: Record<string, unknown> }) =>
      apiFetch(`/api/me/keys/${arg.id}`, { method: 'PATCH', body: arg.body }),
    onSuccess: () => {
      toast.success(t('common:saved'))
      setEditor(null)
      invalidate()
    },
  })
  const remove = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/me/keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success(t('common:deleted'))
      invalidate()
    },
  })
  const busy = create.isPending || patch.isPending
  const quotaChanged = keyQuotaMicro(limits.quota) !== (editing?.quota_micro ?? null)
  const disabled = !!limitsError || (quick ? restricted || !quotaSupported || !quotaChanged : !draft.trim())
    || (restricted && !!editing && (editing.id !== me.data?.key_id || draft.trim() === editing.name))
  const submitEditor = () => {
    if (!editor || disabled || busy) return
    const quota = quotaSupported ? keyQuotaMicro(limits.quota) : undefined
    if (editor.mode === 'quota') {
      patch.mutate({ id: editor.key.id, body: { quota_micro: quota } })
      return
    }
    const name = draft.trim()
    const restrictions = {
      expires_at: limits.expires ? new Date(limits.expires).toISOString() : editing?.expires_at !== undefined ? null : undefined,
      quota_micro: quota,
      model_allowlist: limits.models.length ? limits.models : editing?.model_allowlist !== undefined ? null : undefined,
    }
    if (editor.mode === 'create') create.mutate({ name, group, ips, scopes, restrictions })
    else {
      const nextScopes = scopes.length ? scopes : editing?.scopes?.length ? null : undefined
      patch.mutate({ id: editor.key.id, body: restricted ? { name } : { ...restrictions, name, group_code: group || null, ip_allowlist: ips.length ? ips : null, ...(nextScopes !== undefined ? { scopes: nextScopes } : {}) } })
    }
  }
  const usageKey = rows.find(key => key.id === usageKeyId)
  const groupPicker = (selectable.length > 0 || group !== '') && (
    <Field label={t('portal:keyGroup')} htmlFor="key-group" hint={t('portal:keyGroupHint')}>
      <Select id="key-group" className="w-full" value={group} onChange={setGroup}
        placeholder={t('portal:keyGroupFollow', { group: groups.data?.current ?? '' })}
        options={selectable.map(g => ({ value: g.code, label: `${g.code} · ×${formatRatio(g.ratio)}${g.description ? ` · ${g.description}` : ''}` }))} />
    </Field>
  )
  return (
    <div className="list-page">
      <PageHeader compact
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full"
        title={t('portal:keys')}
        description={t('portal:keysDesc')}
        meta={total !== undefined && t('common:resultCount', { n: total })}
        action={<>
          <Button variant="outline" className="max-sm:size-11 max-sm:px-0" disabled={typing} loading={keys.isFetching} onClick={() => void keys.refetch()}>
            <RotateCw aria-hidden className="size-[18px] sm:size-4" />
            <span className="max-sm:sr-only">{t('common:refresh')}</span>
          </Button>
          <Button variant="outline" className="max-sm:h-11 max-sm:grow max-sm:px-2" onClick={() => guide.open()}>
            <BookOpen className="h-4 w-4" />{t('portal:keysGuideAction')}
          </Button>
          <Button className="max-sm:h-11 max-sm:grow max-sm:px-2" disabled={noWebSession} onClick={() => openEditor()}>
            <Plus className="h-4 w-4" />{t('portal:keyCreate')}
          </Button>
        </>}
      />
      {dialog}
      {!changing && rows.some(key => key.usage_trend === undefined) && <Alert tone="warning">{t('portal:keyTrendUpgradeHint')}</Alert>}
      {(noWebSession || sessionMsg || restricted) && <Alert tone="warning" onClose={sessionMsg ? () => setSessionMsg(null) : undefined}>
        {sessionMsg ?? t(restricted ? 'errors:key_limits_session_required' : 'portal:keysSessionRequired')}
      </Alert>}
      {minted !== null && (
        <Alert
          tone={minted.copy_available ? 'success' : 'warning'}
          title={t('portal:keyMinted', { name: minted.name })}
          className="@container/receipt flex-wrap"
          action={
            <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:[&>*]:min-h-11 @max-[45rem]/receipt:w-full @max-[45rem]/receipt:[&>*]:grow @min-[45rem]/receipt:ms-auto @min-[45rem]/receipt:max-w-[60%]">
              <Button size="sm" variant="outline" onClick={() => guide.open({ apiKey: minted.api_key, keyId: minted.copy_available ? minted.id : undefined })}>
                <BookOpen className="h-3.5 w-3.5" />{t('portal:keyMintedGuide')}
              </Button>
              {minted.copy_available && <Link to="/portal/playground" search={{ api_key_id: minted.id }} className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                <FlaskConical className="h-3.5 w-3.5" />{t('portal:guideTryPlayground')}
              </Link>}
              <Button size="sm" variant="outline" onClick={() => setMinted(null)}>{t('portal:keyMintedDone')}</Button>
            </div>
          }
        >
          <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-card p-2">
            <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">{minted.api_key}</code>
            <CopyButton value={minted.api_key} className="max-md:size-11" />
          </div>
          <span className="mt-1.5 block text-xs">{t(minted.copy_available ? 'portal:keyMintedSavedHint' : 'portal:keyMintedHint')}</span>
        </Alert>
      )}
      <Toolbar filters={<SearchInput className="w-full sm:w-80" inputClassName="max-md:h-11" value={keyQuery} onChange={search}
        placeholder={t('portal:keysSearchPlaceholder')} aria-label={t('portal:keysSearchPlaceholder')} />} />
      <ListState query={changing ? { ...keys, isPending: true, isError: false } : keys} skeleton={{ rows: 4, cols: 6 }}
        empty={q ? <EmptyState icon={KeyRound} title={t('common:noResults')} hint={t('common:noResultsHint')}
          action={<Button variant="outline" onClick={() => search('')}>{t('common:clearFilters')}</Button>} />
          : <EmptyState icon={KeyRound} hint={t('portal:keysEmptyHint')}
            action={<Button variant="outline" disabled={noWebSession} onClick={() => openEditor()}><Plus className="h-4 w-4" />{t('portal:keyCreate')}</Button>} />}>
        <KeyTable rows={rows} loginId={me.data?.key_id} restricted={restricted} hasSession={me.data?.has_web_session === true} quotaSupported={quotaSupported && !restricted}
          resetKey={`${q}:${pager.offset}:${pager.limit}`} onUsage={setUsageKeyId} onEdit={openEditor}
          onToggle={k => patch.mutate({ id: k.id, body: { status: k.status === 1 ? 2 : 1 } })}
          onRemove={k => confirm({ title: t('common:confirmDeleteTitle', { name: k.name }), description: t('common:confirmKeyDelete'),
            requireText: k.name, onConfirm: () => remove.mutate(k.id) })} />
      </ListState>
      <Pagination {...pager} total={total} />
      {usageKey && <KeyUsageDrawer key={usageKey.id} apiKey={usageKey} onClose={() => setUsageKeyId(null)} />}
      <Drawer open={editor !== null} presentation={quick ? 'compact' : 'standard'} dirty={quick ? quotaChanged : editorDirty}
        busy={busy} onClose={() => setEditor(null)}
        title={t(quick ? 'portal:keyQuotaAdjust' : editing ? 'portal:keyRename' : 'portal:keyCreate')}
        subject={quick && editing ? `${editing.name} · #${editing.id}` : undefined}
        description={quick ? t('portal:keyQuotaPrompt') : editing ? undefined : t('portal:keyCreateHint')}
        footer={requestClose => <>
          <Button variant="ghost" disabled={busy} onClick={requestClose}>{t('common:cancel')}</Button>
          <Button loading={busy} disabled={disabled} onClick={submitEditor}>{t(editing ? 'common:save' : 'common:create')}</Button>
        </>}>
        <form className="flex flex-col gap-5" onSubmit={e => { e.preventDefault(); submitEditor() }}>
          {quick ? <KeyQuotaField value={limits.quota} onChange={quota => setLimits({ ...limits, quota })} supported={quotaSupported} used={used} /> : <>
            <Field label={t('portal:keyName')} htmlFor="key-name" hint={t('portal:keyNameHint')}>
              <Input id="key-name" value={draft} onChange={e => setDraft(e.target.value)} />
            </Field>
            {editing && restricted ? <p className="text-sm text-warning-ink">{t('errors:key_limits_session_required')}</p> : <>
              <KeyLimitsFields value={limits} onChange={setLimits} group={group || groups.data?.current || ''} quotaSupported={quotaSupported} used={used} groupPicker={groupPicker} />
              <Field label={t('portal:keyIp')} htmlFor="key-ips" hint={t('portal:keyIpHint')}>
                <TagInput id="key-ips" value={ips} onChange={setIps} placeholder={t('portal:keyIpPlaceholder')} />
              </Field>
              <Field label={t('portal:keyScopes')} hint={t('portal:keyScopesHint')}>
                <div className="flex flex-wrap gap-1.5" data-slot="key-scopes">
                  {API_KEY_SCOPES.map((scope) => {
                    const active = scopes.includes(scope)
                    return (
                      <Button
                        key={scope}
                        type="button"
                        size="xs"
                        variant={active ? 'secondary' : 'outline'}
                        aria-pressed={active}
                        className={cn('font-mono', active && 'bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border')}
                        onClick={() => setScopes(prev => prev.includes(scope) ? prev.filter(s => s !== scope) : [...prev, scope])}
                      >
                        {scope}
                      </Button>
                    )
                  })}
                </div>
              </Field>
            </>}
          </>}
          {limitsError && <p role="alert" className="text-sm text-destructive-ink">{t(limitsError)}</p>}
        </form>
      </Drawer>
    </div>
  )
}
