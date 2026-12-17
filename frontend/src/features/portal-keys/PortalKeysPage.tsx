import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { BookOpen, FlaskConical, KeyRound, Pencil, Plus, Power, PowerOff, RotateCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { ListState } from '@/components/ui/list-state'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { useGuide } from '@/features/portal-guide/guide-state'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { useMe } from '@/hooks/use-auth'
import { ApiError, apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { Select } from '@/components/ui/select'
import { TagInput } from '@/components/ui/tag-input'
import { formatCount, formatMoney, formatRatio } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { KeyUsageDrawer } from './KeyUsageDrawer'
import { KeyUsageSparkline } from './KeyUsageSparkline'
import { KeyCopyButton } from './KeyCopyButton'
import { fetchMyKeys } from './api'
import type { MyKey } from './api'
import { emptyKeyLimits, KeyLimitsFields, keyLimitsError, keyQuotaMicro, keyQuotaText } from './KeyLimitsFields'
import type { KeyLimitsDraft } from './KeyLimitsFields'

type KeyRow = MyKey

interface SelectableGroup {
  code: string
  ratio: string
  description: string | null
  source: 'assigned' | 'self_select' | 'default'
}

type Editor =
  | { mode: 'create' }
  | { mode: 'rename'; id: number; name: string; group: string | null; ips: string[]; limits?: Pick<KeyRow, 'quota_micro' | 'expires_at' | 'model_allowlist'> }

/// 门户密钥页：列表 + 自助新建（new-api 令牌页的"添加令牌"）。
///
/// 新建走 `/auth/keys`（会话鉴权，与 Team/TOTP 同轨）：邮箱密码登录的用户在这里
/// 直接建；API Key 登录的浏览器没有 session 会 401——降级为"请改用邮箱密码登录"
/// 而不是哑按钮。已加密保存的密钥可经账号会话按需复制；历史哈希不能还原。
///
/// 新建与改名都走抽屉：此前改名表单出现在表格上方、与被改的那一行相隔半屏，
/// 看不出改的是哪一把。
export function PortalKeysPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const queryClient = useQueryClient()
  const me = useMe()
  const [editor, setEditor] = useState<Editor | null>(null)
  const [usageKeyId, setUsageKeyId] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [limits, setLimits] = useState<KeyLimitsDraft>(emptyKeyLimits)
  const limitsError = keyLimitsError(limits)
  // 分组：'' = 跟随用户分组
  const [group, setGroup] = useState('')
  // IP 白名单草稿：空 = 不限
  const [ips, setIps] = useState<string[]>([])
  const [minted, setMinted] = useState<{ id: number; name: string; api_key: string; copy_available?: boolean } | null>(null)
  const [sessionMsg, setSessionMsg] = useState<string | null>(null)
  const [keyQuery, setKeyQuery] = useState('')
  const { confirm, dialog } = useConfirm()
  const guide = useGuide()
  const noWebSession = me.data?.has_web_session === false
  const { query: keys, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.keysPage(page),
    queryFn: (page) => fetchMyKeys(page),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  })
  const needle = keyQuery.trim().toLowerCase()
  const visibleRows = needle === ''
    ? rows
    : rows.filter((k) =>
      k.name.toLowerCase().includes(needle)
      || k.key_prefix.toLowerCase().includes(needle)
      || (k.group_override?.toLowerCase().includes(needle) ?? false),
    )
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.keys })

  // 可选分组由系统配置与用户权限确定。
  const groups = useQuery({
    queryKey: qk.myGroups,
    queryFn: () => apiFetch<{ current: string; data: SelectableGroup[] }>('/api/me/groups'),
    staleTime: 60_000,
  })
  const selectable = groups.data?.data ?? []
  const showGroupPicker = selectable.length > 0 || group !== ''

  const initialLimits = (e: Editor) => e.mode === 'rename' ? {
    expires: e.limits?.expires_at ? dayjs(e.limits.expires_at).format('YYYY-MM-DDTHH:mm:ss') : '',
    quota: keyQuotaText(e.limits?.quota_micro),
    models: e.limits?.model_allowlist ?? [],
  } : emptyKeyLimits()
  const editorDirty = editor !== null && (
    draft !== (editor.mode === 'rename' ? editor.name : '') || group !== (editor.mode === 'rename' ? editor.group ?? '' : '')
    || JSON.stringify(ips) !== JSON.stringify(editor.mode === 'rename' ? editor.ips : [])
    || JSON.stringify(limits) !== JSON.stringify(initialLimits(editor))
  )
  const openEditor = (e: Editor) => {
    setEditor(e)
    setDraft(e.mode === 'rename' ? e.name : '')
    setGroup(e.mode === 'rename' ? (e.group ?? '') : '')
    setIps(e.mode === 'rename' ? e.ips : [])
    setLimits(initialLimits(e))
  }

  const create = useMutation({
    mutationFn: (arg: { name: string; group: string; ips: string[]; restrictions: Record<string, unknown> }) =>
      apiFetch<{ key_id: number; api_key: string; copy_available?: boolean }>('/auth/keys', {
        method: 'POST',
        body: {
          ...arg.restrictions,
          name: arg.name,
          group_code: arg.group === '' ? undefined : arg.group,
          ip_allowlist: arg.ips.length === 0 ? undefined : arg.ips,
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

  const submitEditor = () => {
    const name = draft.trim()
    if (name === '' || editor === null || limitsError || create.isPending || patch.isPending) return
    const old = editor.mode === 'rename' ? editor.limits : undefined
    const restrictions = {
      expires_at: limits.expires ? new Date(limits.expires).toISOString() : old?.expires_at !== undefined ? null : undefined,
      quota_micro: keys.data?.key_limits_supported ? keyQuotaMicro(limits.quota) : undefined,
      model_allowlist: limits.models.length ? limits.models : old?.model_allowlist !== undefined ? null : undefined,
    }
    if (editor.mode === 'create') create.mutate({ name, group, ips, restrictions })
    else
      patch.mutate({
        id: editor.id,
        body: {
          ...restrictions,
          name,
          group_code: group === '' ? null : group,
          ip_allowlist: ips.length === 0 ? null : ips,
        },
      })
  }

  const groupLabel = (g: SelectableGroup) =>
    `${g.code} · ×${formatRatio(g.ratio)}${g.description ? ` · ${g.description}` : ''}`

  const usageKey = rows.find((key) => key.id === usageKeyId)
  return (
    <div className="list-page">
      <PageHeader compact
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full"
        title={t('portal:keys')}
        description={t('portal:keysDesc')}
        meta={keys.data && t('common:resultCount', { n: keys.data.total })}
        action={
          <>
            <Button variant="outline" className="max-sm:size-11 max-sm:px-0" loading={keys.isFetching} onClick={() => void keys.refetch()}>
              <RotateCw aria-hidden className="size-[18px] sm:size-4" />
              <span className="max-sm:sr-only">{t('common:refresh')}</span>
            </Button>
            {/* 密钥页是用户找"怎么用"的第一站：接入指南与新建并列 */}
            <Button variant="outline" className="max-sm:h-11 max-sm:grow max-sm:px-2" onClick={() => guide.open()}>
              <BookOpen className="h-4 w-4" />
              {t('portal:keysGuideAction')}
            </Button>
            <Button className="max-sm:h-11 max-sm:grow max-sm:px-2" disabled={noWebSession} onClick={() => openEditor({ mode: 'create' })}>
              <Plus className="h-4 w-4" />
              {t('portal:keyCreate')}
            </Button>
          </>
        }
      />
      {dialog}

      {rows.some((key) => key.usage_trend === undefined) && (
        <Alert tone="warning">{t('portal:keyTrendUpgradeHint')}</Alert>
      )}

      {noWebSession && sessionMsg === null && (
        <Alert tone="warning">{t('portal:keysSessionRequired')}</Alert>
      )}

      {sessionMsg !== null && (
        <Alert tone="warning" onClose={() => setSessionMsg(null)}>
          {sessionMsg}
        </Alert>
      )}

      {/* 创建后即时复制；是否可再次复制以服务端加密保存结果为准。 */}
      {minted !== null && (
        <Alert
          tone={minted.copy_available ? 'success' : 'warning'}
          title={t('portal:keyMinted', { name: minted.name })}
          className="@container/receipt flex-wrap"
          action={
            <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:[&>*]:min-h-11 @max-[45rem]/receipt:w-full @max-[45rem]/receipt:[&>*]:grow @min-[45rem]/receipt:ms-auto @min-[45rem]/receipt:max-w-[60%]">
              <Button size="sm" variant="outline" onClick={() => guide.open({ apiKey: minted.api_key, keyId: minted.copy_available ? minted.id : undefined })}>
                <BookOpen className="h-3.5 w-3.5" />
                {t('portal:keyMintedGuide')}
              </Button>
              {minted.copy_available && <Link to="/portal/playground" search={{ api_key_id: minted.id }} className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                <FlaskConical className="h-3.5 w-3.5" />
                {t('portal:guideTryPlayground')}
              </Link>}
              <Button size="sm" variant="outline" onClick={() => setMinted(null)}>
                {t('portal:keyMintedDone')}
              </Button>
            </div>
          }
        >
          <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-card p-2">
            <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">
              {minted.api_key}
            </code>
            <CopyButton value={minted.api_key} className="max-md:size-11" />
          </div>
          <span className="mt-1.5 block text-xs">{t(minted.copy_available ? 'portal:keyMintedSavedHint' : 'portal:keyMintedHint')}</span>
        </Alert>
      )}

      {(rows.length > 0 || keyQuery !== '') && (
        <Toolbar
          filters={
            <SearchInput
              className="w-full sm:w-72"
              value={keyQuery}
              onChange={setKeyQuery}
              placeholder={t('portal:keysSearchPlaceholder')}
              aria-label={t('portal:keysSearchPlaceholder')}
            />
          }
        />
      )}

      <ListState
        query={keys}
        skeleton={{ rows: 3, cols: 10 }}
        empty={
          <EmptyState
            icon={KeyRound}
            hint={t('portal:keysEmptyHint')}
            action={
              <Button variant="outline" disabled={noWebSession} onClick={() => openEditor({ mode: 'create' })}>
                <Plus className="h-4 w-4" />
                {t('portal:keyCreate')}
              </Button>
            }
          />
        }
      >
        {visibleRows.length === 0 && needle !== '' ? (
          <EmptyState
            icon={KeyRound}
            title={t('common:noResults')}
            hint={t('common:noResultsHint')}
            action={
              <Button variant="outline" onClick={() => setKeyQuery('')}>
                {t('common:clearFilters')}
              </Button>
            }
          />
        ) : (
        <Table stickyHeader stickyFirstColumn
          wrapperClassName="[&_[data-slot=table-viewport]]:@container"
          className="min-w-[1100px] table-fixed [&_th]:px-2 [&_td]:px-2"
          scrollResetKey={`${pager.offset}:${pager.limit}`} aria-label={t('portal:keys')}>
          <colgroup>
            {/* 按滚动区实际宽度给末列的三个触控按钮留出 10rem。 */}
            <col className="w-[clamp(7rem,100cqw-10rem,10rem)]" />
            <col className="w-[136px]" />
            <col className="w-[78px]" />
            <col className="w-[96px]" />
            <col className="w-[126px]" />
            <col className="w-[76px]" />
            <col className="w-[72px]" />
            <col className="w-24" />
            <col className="w-[144px]" />
            <col className="w-[152px] md:w-[116px]" />
          </colgroup>
          <THead>
            <Tr>
              <Th>{t('portal:keyToken')}</Th>
              <Th>{t('portal:keyName')}</Th>
              <Th>{t('common:status')}</Th>
              <Th>{t('portal:keyValidityColumn')}</Th>
              <Th>{t('portal:keySpendQuotaColumn')}</Th>
              <Th>{t('portal:keyTotalRequestsColumn')}</Th>
              <Th>{t('portal:keyRpm')}</Th>
              <Th>{t('portal:keyCreated')}</Th>
              <Th>{t('portal:keyTrendTitle')}</Th>
              <Th className="text-center">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {visibleRows.map((k) => {
              const metadata = [
                `#${k.id}`,
                k.group_override && t('portal:keyGroupPinned', { group: k.group_override }),
                k.model_allowlist?.length && t('portal:keyModelsLimited', { n: k.model_allowlist.length }),
                k.ip_allowlist?.length && t('portal:keyIpPinned', { n: k.ip_allowlist.length }),
              ].filter(Boolean).join(' · ')
              const metadataHint = [metadata, k.model_allowlist?.join(', '), k.ip_allowlist?.join(', ')].filter(Boolean).join('\n')
              // 当前登录正在用的这把：删了或停用就把自己锁在外面（后端同样拒绝 current_key_in_use）
              const current = me.data?.key_id === k.id
              return (
              <Tr key={k.id}>
                <Td>
                  <div className="flex min-w-0 items-center gap-1.5 @max-xs:-mx-1 @max-xs:gap-0.5">
                    <code className="min-w-0 rounded bg-muted/75 px-1.5 py-0.5 font-mono text-xs text-muted-foreground ring-1 ring-inset ring-border/50 @max-xs:break-all @max-xs:px-1 @xs:truncate">{k.key_prefix}…</code>
                    <KeyCopyButton id={k.id} name={k.name} status={k.copy_status} hasSession={me.data?.has_web_session === true} />
                  </div>
                </Td>
                <Td className="text-left font-medium" title={k.name}>
                  {/* 两列网格：名称 / 元数据在左两行，「当前登录」徽标在右列跨两行居中——与同一行「状态」列
                      的徽标同一水平线，而不是挂在第一行上比它高半行。按钮与元数据仍是外层 div 的直接子元素。 */}
                  <div className="grid min-w-0 grid-cols-[minmax(0,max-content)_auto] items-center justify-start gap-x-1.5 leading-tight">
                    <button
                      type="button"
                      className="col-start-1 row-start-1 inline-flex h-6 min-w-0 max-w-full items-center justify-self-start rounded text-left text-foreground outline-none hover:text-primary-ink hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                      aria-label={t('portal:keyUsageOpen', { name: k.name, id: k.id })}
                      aria-haspopup="dialog"
                      onClick={() => setUsageKeyId(k.id)}
                    >
                      <span className="truncate">{k.name}</span>
                    </button>
                    <span className="col-start-1 row-start-2 block h-4 min-w-0 max-w-full truncate text-[11px] leading-4 font-normal text-muted-foreground" title={metadataHint}>{metadata}</span>
                    {current && <div className="col-start-2 row-span-2 row-start-1 flex items-center"><Badge variant="info" className="shrink-0">{t('portal:keyCurrentSession')}</Badge></div>}
                  </div>
                </Td>
                <Td>
                  <Badge dot variant={k.expires_at && dayjs(k.expires_at).isBefore(dayjs()) ? 'destructive' : k.status === 1 ? 'success' : 'muted'}>
                    {k.expires_at && dayjs(k.expires_at).isBefore(dayjs()) ? t('portal:keyExpired') : k.status === 1 ? t('common:enabled') : t('common:disabled')}
                  </Badge>
                </Td>
                <Td className="whitespace-nowrap text-xs text-muted-foreground" title={k.expires_at ? dayjs(k.expires_at).format('YYYY-MM-DD HH:mm:ss') : undefined}>
                  {k.expires_at ? <time dateTime={k.expires_at} className="block leading-4">
                    <span className="block">{dayjs(k.expires_at).format('YYYY-MM-DD')}</span>
                    <span className="block">{dayjs(k.expires_at).format('HH:mm')}</span>
                  </time> : t('portal:keyNoExpiry')}
                </Td>
                <Td className="text-left tabular-nums whitespace-nowrap">
                  <span className="block h-6 truncate leading-6 font-medium" title={formatMoney(k.used_micro, locale)}>{formatMoney(k.used_micro, locale)}</span>
                  <span className="block h-4 truncate text-[11px] leading-4 text-muted-foreground" title={k.quota_mode === 1 && k.quota_micro != null ? formatMoney(k.quota_micro, locale) : undefined}>{k.quota_mode === 1 && k.quota_micro != null ? t('portal:keyQuotaTotal', { amount: formatMoney(k.quota_micro, locale) }) : t('portal:keyUnlimited')}</span>
                </Td>
                <Td className="text-left tabular-nums"><span className="block truncate" title={formatCount(k.requests, locale)}>{formatCount(k.requests, locale)}</span></Td>
                <Td className="text-left tabular-nums text-muted-foreground">
                  <span className="block truncate" title={String(k.rpm_limit ?? '—')}>{k.rpm_limit ?? '—'}</span>
                </Td>
                <Td className="whitespace-nowrap text-xs text-muted-foreground">
                  {dayjs(k.created_at).format('YYYY-MM-DD')}
                </Td>
                <Td>
                  <KeyUsageSparkline trend={k.usage_trend} name={k.name} id={k.id} onClick={() => setUsageKeyId(k.id)} />
                </Td>
                <Td>
                  <div className="flex items-center justify-center gap-0.5">
                    <ActionGroup label={t('common:actions')}>
                      <IconButton
                        icon={k.status === 1 ? PowerOff : Power}
                        label={current && k.status === 1 ? t('portal:keyCurrentNoDisable') : k.status === 1 ? t('common:disable') : t('common:enable')}
                        disabled={current && k.status === 1}
                        tooltip={current && k.status === 1 ? t('portal:keyCurrentNoDisable') : undefined}
                        onClick={() =>
                          patch.mutate({ id: k.id, body: { status: k.status === 1 ? 2 : 1 } })
                        }
                      />
                      <IconButton
                        icon={Pencil}
                        label={t('common:edit')}
                        onClick={() =>
                          openEditor({
                            mode: 'rename',
                            id: k.id,
                            name: k.name,
                            group: k.group_override,
                            ips: k.ip_allowlist ?? [],
                            limits: k,
                          })
                        }
                      />
                      <IconButton
                        icon={Trash2}
                        label={current ? t('portal:keyCurrentNoDelete') : t('common:delete')}
                        variant="destructive"
                        disabled={current}
                        tooltip={current ? t('portal:keyCurrentNoDelete') : undefined}
                        onClick={() =>
                          confirm({
                            title: t('common:confirmDeleteTitle', { name: k.name }),
                            description: t('common:confirmKeyDelete'),
                            requireText: k.name,
                            onConfirm: () => remove.mutate(k.id),
                          })
                        }
                      />
                    </ActionGroup>
                  </div>
                </Td>
              </Tr>
              )
            })}
          </TBody>
        </Table>
        )}
      </ListState>

      <Pagination {...pager} total={keys.data?.total} />

      {usageKey && <KeyUsageDrawer key={usageKey.id} apiKey={usageKey} onClose={() => setUsageKeyId(null)} />}

      <Drawer
        open={editor !== null}
        presentation="standard"
        dirty={editorDirty}
        busy={create.isPending || patch.isPending}
        onClose={() => setEditor(null)}
        title={editor?.mode === 'rename' ? t('portal:keyRename') : t('portal:keyCreate')}
        description={editor?.mode === 'rename' ? undefined : t('portal:keyCreateHint')}
        footer={requestClose =>
          <>
            <Button variant="ghost" disabled={create.isPending || patch.isPending} onClick={requestClose}>
              {t('common:cancel')}
            </Button>
            <Button
              loading={create.isPending || patch.isPending}
              disabled={draft.trim() === '' || !!limitsError}
              onClick={submitEditor}
            >
              {editor?.mode === 'rename' ? t('common:save') : t('common:create')}
            </Button>
          </>
        }
      >
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault()
            submitEditor()
          }}
        >
          <Field label={t('portal:keyName')} htmlFor="key-name" hint={t('portal:keyNameHint')}>
            <Input id="key-name" value={draft} onChange={(e) => setDraft(e.target.value)} />
          </Field>
          {/* 分组选择：价随组走，可选集合由站长划定 */}
          {showGroupPicker && (
            <Field label={t('portal:keyGroup')} htmlFor="key-group" hint={t('portal:keyGroupHint')}>
              <Select
                id="key-group"
                className="w-full"
                value={group}
                onChange={setGroup}
                placeholder={t('portal:keyGroupFollow', { group: groups.data?.current ?? '' })}
                options={selectable.map((g) => ({ value: g.code, label: groupLabel(g) }))}
              />
            </Field>
          )}
          <KeyLimitsFields value={limits} onChange={setLimits} group={group || groups.data?.current || ''} quotaSupported={keys.data?.key_limits_supported === true} />
          {limitsError && <p role="alert" className="text-sm text-destructive-ink">{t(limitsError)}</p>}
          {/* 来源 IP 白名单：只约束 /v1 调用，门户登录不受限（否则会把自己锁在门外） */}
          <Field label={t('portal:keyIp')} htmlFor="key-ips" hint={t('portal:keyIpHint')}>
            <TagInput
              id="key-ips"
              value={ips}
              onChange={setIps}
              placeholder={t('portal:keyIpPlaceholder')}
            />
          </Field>
        </form>
      </Drawer>
    </div>
  )
}
