import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { AutocompleteInput } from '@/components/ui/autocomplete-input'
import { Badge } from '@/components/ui/badge'
import { FieldGroup } from '@/components/ui/drawer'
import { IconButton } from '@/components/ui/icon-button'
import { Label } from '@/components/ui/input'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import type { GroupListRow } from '@/features/groups/types'
import { apiFetch } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { describeError } from '@/lib/i18n'
import { formatRatio } from '@/lib/money'
import { qk } from '@/lib/query-keys'

export function GroupsSection({
  userId,
  current,
  ready = true,
  onDone,
  onDirtyChange,
}: {
  userId: number
  current: string[]
  ready?: boolean
  onDone: () => Promise<void>
  onDirtyChange: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  // Late overview responses may supply current groups; do not initialise an empty draft first.
  // Once editing starts, a background refetch must not replace the administrator's choices.
  const [draft, setDraft] = useState<string[] | null>(null)
  const [search, setSearch] = useState('')
  const codes = draft ?? current
  const catalog = useQuery({
    queryKey: qk.adminGroupOptions,
    // 不传 limit 后端只回第一页（20 条）：逐页拿全，否则第 21 个以后的分组会被当成「不存在」、保存被禁用
    queryFn: async () => ({ data: await loadAll<GroupListRow>('/admin/groups', (g) => g.group_code) }),
    retry: false,
  })
  const byCode = new Map((catalog.data?.data ?? []).map((group) => [group.group_code, group]))
  const missing = catalog.isSuccess ? codes.filter((code) => !byCode.has(code)) : []
  const changed = codes.length !== current.length || codes.some((code, index) => code !== current[index])

  useEffect(() => onDirtyChange(changed), [changed, onDirtyChange])

  // 覆盖式设置分组：后端按 (group_code, priority) 全量替换，故 UI 也是全量提交
  const setGroups = useMutation({
    mutationFn: () => {
      if (!ready || !catalog.isSuccess || codes.some((code) => !byCode.has(code))) {
        throw new Error(t('admin:userGroupsInvalid'))
      }
      return apiFetch<{ keys_reset?: number }>(`/admin/users/${userId}/groups`, {
        method: 'POST',
        body: {
          groups: codes.map((group_code, idx) => ({
            group_code,
            priority: codes.length - idx,
          })),
        },
      })
    },
    onSuccess: async (r) => {
      toast.success(r.keys_reset ? t('admin:userGroupsKeysReset', { n: r.keys_reset }) : t('common:saved'))
      await onDone()
      setDraft(null)
    },
    onError: (err) => {
      toast.error(describeError(err))
      void queryClient.invalidateQueries({ queryKey: qk.adminGroupOptions })
    },
  })

  const disabled = !ready || !catalog.isSuccess || setGroups.isPending
  const move = (index: number, direction: -1 | 1) => {
    const next = [...codes]
    const target = index + direction
    if (disabled || target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    setDraft(next)
  }

  return (
    <FieldGroup title={t('admin:userGroups')} hint={t('admin:userGroupsHint')}>
      {!ready || catalog.isPending ? <LoadingState /> : catalog.isError ? (
        <ErrorState message={describeError(catalog.error)} onRetry={() => void catalog.refetch()} />
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={`user-${userId}-group-search`}>{t('admin:userGroupsAdd')}</Label>
            <AutocompleteInput
              id={`user-${userId}-group-search`}
              value={search}
              onChange={setSearch}
              onChoose={(code) => {
                if (disabled || !byCode.has(code) || codes.includes(code)) return
                if (byCode.get(code)?.published === false) {
                  toast.warning(t('admin:userGroupsUnpublished', { code }))
                  return
                }
                setDraft([...codes, code])
                setSearch('')
              }}
              options={(catalog.data?.data ?? []).filter((group) => !codes.includes(group.group_code)).map((group) => ({
                value: group.group_code,
                label: group.description ?? undefined,
                description: [
                  t('admin:userGroupsRatio', { ratio: formatRatio(group.group_ratio ?? '1') }),
                  t(group.self_select ? 'admin:userGroupsPublic' : 'admin:userGroupsAdminOnly'),
                  group.published === false && t('admin:groupUnpublished'),
                ].filter(Boolean).join(' · '),
              }))}
              placeholder={t('admin:userGroupsSearch')}
              emptyHint={catalog.data?.data.length ? t('admin:userGroupsNoMatch') : t('admin:userGroupsNoCatalog')}
              disabled={setGroups.isPending}
              search
            />
          </div>
          <ol aria-label={t('admin:userGroupsSelected')} className="flex max-h-80 min-w-0 flex-col gap-2 overflow-y-auto">
            {codes.map((code, index) => {
              const group = byCode.get(code)
              return <li key={code} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-2 rounded-lg border border-border bg-card p-2 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-muted text-xs font-medium tabular-nums text-muted-foreground">{index + 1}</span>
                <div className="min-w-0 flex-1">
                  <span className="block break-all font-mono text-xs font-medium">{code}</span>
                  {group && <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                    <span>{t('admin:userGroupsRatio', { ratio: formatRatio(group.group_ratio ?? '1') })}</span>
                    <Badge variant={group.self_select ? 'success' : 'muted'}>{t(group.self_select ? 'admin:userGroupsPublic' : 'admin:userGroupsAdminOnly')}</Badge>
                  </span>}
                </div>
                <div className="flex shrink-0 items-center gap-0.5 max-sm:col-span-2 max-sm:justify-end max-sm:[&_button]:size-11">
                  <IconButton icon={ArrowUp} label={t('admin:userGroupsMoveUp', { code })} disabled={disabled || index === 0} onClick={() => move(index, -1)} />
                  <IconButton icon={ArrowDown} label={t('admin:userGroupsMoveDown', { code })} disabled={disabled || index === codes.length - 1} onClick={() => move(index, 1)} />
                  <IconButton icon={X} label={t('admin:userGroupsRemove', { code })} disabled={disabled} onClick={() => setDraft(codes.filter((item) => item !== code))} />
                </div>
              </li>
            })}
          </ol>
          {codes.length === 0 && <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">{t('admin:userGroupsDefaultHint')}</p>}
          {missing.length > 0 && <p role="alert" className="text-xs text-destructive-ink">{t('admin:userGroupsMissing', { codes: missing.join(', ') })}</p>}
          <p className="text-xs leading-5 text-muted-foreground">{t('admin:userGroupsPolicy')}</p>
        </>
      )}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        disabled={disabled || missing.length > 0 || !changed}
        loading={setGroups.isPending}
        onClick={() => setGroups.mutate()}
      >
        {t('common:save')}
      </Button>
    </FieldGroup>
  )
}
