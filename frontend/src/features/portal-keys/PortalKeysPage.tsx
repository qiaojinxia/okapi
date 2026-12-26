import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { BookOpen, FlaskConical, KeyRound, Plus, RotateCw } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm'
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
import { isBehindModal } from '@/hooks/use-modal-focus'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { ApiError, apiFetch, registerAuthReset } from '@/lib/api'
import { API_KEY_SCOPES, ERROR_CODES } from '@/lib/contracts.gen'
import { describeError } from '@/lib/i18n'
import { formatRatio } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { fetchMyKeys, type MyKey } from './api'
import { emptyKeyLimits, KeyLimitsFields, keyLimitsError, keyQuotaMicro, keyQuotaText, KeyQuotaField, type KeyLimitsDraft } from './KeyLimitsFields'
import { KeyTable } from './KeyTable'

const KeyUsageDrawer = lazy(() =>
  import('./KeyUsageDrawer').then((mod) => ({ default: mod.KeyUsageDrawer })),
)

const route = getRouteApi('/portal/keys')

interface SelectableGroup {
  code: string
  ratio: string
  description: string | null
}

type Editor = { mode: 'create' } | { mode: 'edit' | 'quota'; key: MyKey }
type KeyWrite =
  | { id: number; action: 'save'; editor: Editor; body: Record<string, unknown> }
  | { id: number; action: 'enable' | 'disable'; name: string }
  | { id: number; action: 'delete' }

const rowWrites = { mutationKey: qk.keys, exact: true }
const createMutationKey = [...qk.keys, 'create'] as const
const pendingLabels = {
  save: 'common:loading', enable: 'portal:keyEnabling', disable: 'portal:keyDisabling', delete: 'portal:keyDeleting',
} as const

let sessionVersion = 0
let savedSearch: { userId: number; keyId: number; value: string } | undefined
registerAuthReset(() => {
  savedSearch = undefined
  sessionVersion++
})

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
  const version = useSyncExternalStore(registerAuthReset, () => sessionVersion)
  return <PortalKeysSession key={version} />
}

function PortalKeysSession() {
  const { t } = useTranslation()
  const { create: startCreating } = route.useSearch()
  const navigate = route.useNavigate()
  const queryClient = useQueryClient()
  const me = useMe()
  const [editor, setEditor] = useState<Editor | null>(null)
  const [usage, setUsage] = useState<{ key: MyKey; viewer: string; missingAt?: number } | null>(null)
  const page = useRef<HTMLDivElement>(null)
  const previousUsage = useRef<MyKey | null>(null)
  const [draft, setDraft] = useState('')
  const [limits, setLimits] = useState<KeyLimitsDraft>(emptyKeyLimits)
  const [group, setGroup] = useState('')
  const [ips, setIps] = useState<string[]>([])
  const [scopes, setScopes] = useState<string[]>([])
  const [minted, setMinted] = useState<{ id: number; name: string; api_key: string; copy_available?: boolean } | null>(null)
  const [sessionMsg, setSessionMsg] = useState<string | null>(null)
  const [filter, setFilter] = useState(savedSearch)
  const keyQuery = filter && filter.userId === me.data?.user_id && filter.keyId === me.data.key_id ? filter.value : ''
  const [deleting, setDeleting] = useState<MyKey | null>(null)
  const creating = useIsMutating({ mutationKey: createMutationKey }) > 0
  const writes = useMutationState({
    filters: { ...rowWrites, status: 'pending' },
    select: ({ state }) => state.variables as KeyWrite,
  })
  const pending = new Map(writes.map(({ id, action }) => [id, t(pendingLabels[action])]))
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
  const changing = typing || keys.isPlaceholderData || (keys.data !== undefined && keys.isFetching && !keys.isFetchedAfterMount && !pending.size)
  const total = keys.data?.total
  const walletId = me.data?.wallet_user_id ?? me.data?.user_id
  const viewer = me.data && `${me.data.user_id}:${walletId}:${me.data.key_id}`
  const denied = [me.error, keys.error].some(err => err instanceof ApiError && err.status === 403 && err.code === ERROR_CODES.PERMISSION_DENIED)
  const openUsage = (id: number) => {
    if (!me.data || !viewer || denied || changing || pending.has(id)) return
    if (walletId !== me.data.user_id && id !== me.data.key_id) return
    const key = rows.find(row => row.id === id)
    if (key) setUsage({ key, viewer })
  }
  const closeUsage = (id: number) => setUsage(active => active?.key.id === id ? null : active)
  const available = keys.isSuccess && !changing
  const currentKey = usage && available ? rows.find(row => row.id === usage.key.id) : undefined
  // 仅两次完整且未筛选的结果都缺少该密钥，才按移除处理。
  const missing = usage && available && !q && pager.offset === 0 && rows.length === total && !currentKey
  const removed = missing && usage.missingAt != null && keys.dataUpdatedAt > usage.missingAt
  const revoked = usage && (denied || removed || (viewer !== undefined && viewer !== usage.viewer))
  const usageKey = revoked ? null : usage?.key ?? null
  if (usage && !revoked) {
    if (missing && usage.missingAt == null) setUsage({ ...usage, missingAt: keys.dataUpdatedAt })
    if (currentKey && (currentKey !== usage.key || usage.missingAt != null)) setUsage({ key: currentKey, viewer: usage.viewer })
  }
  useEffect(() => {
    if (!revoked) return
    setUsage(null)
    toast.error(t('portal:keyUsageUnavailable'))
  }, [revoked, t])
  useEffect(() => {
    const previous = previousUsage.current
    previousUsage.current = usageKey
    if (!previous || usageKey) return
    // Let the dialog restore its opener first; polling may have replaced or removed that row.
    queueMicrotask(() => {
      const root = page.current
      if (!root || document.activeElement !== document.body || isBehindModal(root)) return
      const label = t('portal:keyUsageOpen', { name: previous.name, id: previous.id })
      const target = root.querySelector<HTMLButtonElement>(`button[aria-label="${CSS.escape(label)}"]:enabled`)
        ?? root.querySelector<HTMLInputElement>('input[type="search"]')
      target?.focus()
    })
  }, [usageKey, t])
  const search = (value: string) => {
    if (!me.data) return
    const term = searchTerm(value)
    savedSearch = term ? { userId: me.data.user_id, keyId: me.data.key_id, value: term } : undefined
    setFilter(savedSearch)
    if (pager.offset) pager.onOffset(0)
  }
  const invalidate = () => queryClient.invalidateQueries({ queryKey: qk.keys })
  const groups = useQuery({
    queryKey: qk.myGroups,
    queryFn: () => apiFetch<{ current: string; data: SelectableGroup[] }>('/api/me/groups'),
    staleTime: 60_000,
  })
  const selectable = groups.data?.data ?? []
  const editing = editor && editor.mode !== 'create' ? editor.key : undefined
  const quick = editor?.mode === 'quota'
  const isDelegated = me.data !== undefined && (me.data.wallet_user_id ?? me.data.user_id) !== me.data.user_id
  const restricted = isDelegated || (me.data?.key_limits?.restricted === true && !me.data.has_web_session)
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
    mutationKey: createMutationKey,
    mutationFn: (arg: { editor: Editor; name: string; group: string; ips: string[]; scopes: string[]; restrictions: Record<string, unknown> }) =>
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
      setEditor(active => active === arg.editor ? null : active)
      setSessionMsg(null)
      void invalidate()
    },
    onError: (err, arg) => {
      if (err instanceof ApiError && err.status === 401) {
        setEditor(active => active === arg.editor ? null : active)
        setSessionMsg(t('portal:keysSessionRequired'))
        return
      }
      toast.error(describeError(err))
    },
  })
  const write = useMutation({
    mutationKey: rowWrites.mutationKey,
    mutationFn: (arg: KeyWrite) => {
      const path = `/api/me/keys/${arg.id}`
      if (arg.action === 'delete') return apiFetch(path, { method: 'DELETE' })
      const body = arg.action === 'save' ? arg.body : { status: arg.action === 'enable' ? 1 : 2 }
      return apiFetch(path, { method: 'PATCH', body })
    },
    onSuccess: (_, arg) => {
      if (arg.action === 'save') {
        setEditor(active => active === arg.editor ? null : active)
        toast.success(t('common:saved'))
      } else if (arg.action === 'delete') {
        closeUsage(arg.id)
        toast.success(t('common:deleted'))
      } else {
        toast.success(t(arg.action === 'enable' ? 'portal:keyEnabledToast' : 'portal:keyDisabledToast', { name: arg.name }))
      }
      return invalidate()
    },
    onSettled: (_, error, arg) => {
      if (error instanceof ApiError && error.status === 404 && error.code === ERROR_CODES.NOT_FOUND) closeUsage(arg.id)
    },
  })
  const writeKey = (arg: KeyWrite) => {
    if (!me.data || queryClient.isMutating({ ...rowWrites, predicate: ({ state }) => (state.variables as KeyWrite).id === arg.id })) return
    if (arg.action !== 'save' && (changing || restricted || (arg.id === me.data.key_id && arg.action !== 'enable'))) return
    write.mutate(arg)
  }
  const busy = editing ? pending.has(editing.id) : editor?.mode === 'create' && creating
  const quotaChanged = keyQuotaMicro(limits.quota) !== (editing?.quota_micro ?? null)
  const disabled = !me.data || (editor?.mode === 'create' && noWebSession) || !!limitsError
    || (quick ? restricted || !quotaSupported || !quotaChanged : !draft.trim())
    || (restricted && !!editing && (editing.id !== me.data.key_id || draft.trim() === editing.name))
  const submitEditor = () => {
    if (!editor || disabled || busy) return
    const quota = quotaSupported ? keyQuotaMicro(limits.quota) : undefined
    if (editor.mode === 'quota') {
      writeKey({ id: editor.key.id, action: 'save', editor, body: { quota_micro: quota } })
      return
    }
    const name = draft.trim()
    const restrictions = {
      expires_at: limits.expires ? new Date(limits.expires).toISOString() : editing?.expires_at !== undefined ? null : undefined,
      quota_micro: quota,
      model_allowlist: limits.models.length ? limits.models : editing?.model_allowlist !== undefined ? null : undefined,
    }
    if (editor.mode === 'create') {
      if (!queryClient.isMutating({ mutationKey: createMutationKey })) create.mutate({ editor, name, group, ips, scopes, restrictions })
    } else {
      const nextScopes = scopes.length ? scopes : editing?.scopes?.length ? null : undefined
      const body = restricted ? { name } : { ...restrictions, name, group_code: group || null, ip_allowlist: ips.length ? ips : null, ...(nextScopes !== undefined ? { scopes: nextScopes } : {}) }
      writeKey({ id: editor.key.id, action: 'save', editor, body })
    }
  }
  const groupPicker = (selectable.length > 0 || group !== '') && (
    <Field label={t('portal:keyGroup')} htmlFor="key-group" hint={t('portal:keyGroupHint')}>
      <Select id="key-group" className="w-full" value={group} onChange={setGroup}
        placeholder={t('portal:keyGroupFollow', { group: groups.data?.current ?? '' })}
        options={selectable.map(g => ({ value: g.code, label: `${g.code} · ×${formatRatio(g.ratio)}${g.description ? ` · ${g.description}` : ''}` }))} />
    </Field>
  )
  return (
    <div ref={page} className="list-page">
      <PageHeader compact
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full"
        title={t('portal:keys')}
        description={t('portal:keysDesc')}
        meta={<span role="status">{changing ? t('portal:keysUpdating') : total !== undefined && t('common:resultCount', { n: total })}</span>}
        action={<>
          <Button variant="outline" className="max-sm:size-11 max-sm:px-0" disabled={typing} loading={keys.isFetching} onClick={() => void keys.refetch()}>
            <RotateCw aria-hidden className="size-[18px] sm:size-4" />
            <span className="max-sm:sr-only">{t('common:refresh')}</span>
          </Button>
          <Button variant="outline" className="max-sm:h-11 max-sm:grow max-sm:px-2" onClick={() => guide.open()}>
            <BookOpen className="h-4 w-4" />{t('portal:keysGuideAction')}
          </Button>
          <Button className="max-sm:h-11 max-sm:grow max-sm:px-2" disabled={!me.data || noWebSession || creating} onClick={() => openEditor()}>
            <Plus className="h-4 w-4" />{t('portal:keyCreate')}
          </Button>
        </>}
      />
      <ConfirmDialog onClose={() => setDeleting(null)} req={deleting && {
        title: t('common:confirmDeleteTitle', { name: deleting.name }), description: t('common:confirmKeyDelete'),
        requireText: deleting.name,
        disabled: changing || !me.data || restricted || deleting.id === me.data.key_id || pending.has(deleting.id)
          || !rows.some(k => k.id === deleting.id && k.name === deleting.name),
        onConfirm: () => writeKey({ action: 'delete', id: deleting.id }),
      }} />
      {rows.some(key => key.usage_trend === undefined) && <Alert tone="warning">{t('portal:keyTrendUpgradeHint')}</Alert>}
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
      <Toolbar filters={<SearchInput className="w-full sm:w-80" inputClassName="max-md:h-11" value={keyQuery} onChange={search} disabled={!me.data}
        placeholder={t('portal:keysSearchPlaceholder')} aria-label={t('portal:keysSearchPlaceholder')} />} />
      <ListState query={keys} skeleton={{ rows: 4, cols: 6 }}
        empty={changing ? null : q ? <EmptyState icon={KeyRound} title={t('common:noResults')} hint={t('common:noResultsHint')}
          action={<Button variant="outline" onClick={() => search('')}>{t('common:clearFilters')}</Button>} />
          : <EmptyState icon={KeyRound} hint={noWebSession ? undefined : t('portal:keysEmptyHint')} />}>
        <KeyTable rows={rows} loginId={me.data?.key_id} restricted={restricted} hasSession={me.data?.has_web_session === true} quotaSupported={quotaSupported && !restricted}
          updating={changing} pending={pending} resetKey={`${q}:${pager.offset}:${pager.limit}`}
          onUsage={openUsage} onEdit={openEditor} onRemove={setDeleting}
          onToggle={k => writeKey({ id: k.id, action: k.status === 1 ? 'disable' : 'enable', name: k.name })} />
      </ListState>
      <Pagination {...pager} total={total} disabled={changing} />
      {usageKey && (
        <Suspense fallback={null}>
          <KeyUsageDrawer key={usageKey.id} apiKey={usageKey} unconfirmed={usage?.missingAt != null} onClose={() => closeUsage(usageKey.id)} />
        </Suspense>
      )}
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
