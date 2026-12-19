import { useMutation, useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { ArrowUpRight, ShieldCheck } from 'lucide-react'
import { useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useConfirm } from '@/components/ui/confirm'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { Input, Label } from '@/components/ui/input'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { Switch } from '@/components/ui/switch'
import { WorkspacePanel, type EditorModeProps } from '@/components/ui/workspace-panel'
import { roleOptions, type RoleRow } from '@/features/roles/api'
import { apiFetch } from '@/lib/api'
import { PERMISSIONS, type PermissionCode } from '@/lib/contracts.gen'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

/// 后端支持 `.own` 属主范围的渠道权限点：在权限网格内提供直接切换，不必手写 JSON。
const SCOPED_OWN = new Set(['channel.read', 'channel.write'])
const isManagedOwn = (permission: string) => permission.endsWith('.own') && SCOPED_OWN.has(permission.slice(0, -4))

type TemplatePermission = PermissionCode | 'channel.read.own' | 'channel.write.own'
const ROLE_TEMPLATES: readonly {
  code: string
  permissions: readonly TemplatePermission[]
}[] = [
  { code: 'ops_readonly', permissions: ['channel.read', 'pricing.read', 'user.read', 'billing.read', 'monitor.read', 'audit.read', 'settings.read'] },
  { code: 'channel_owner', permissions: ['channel.read.own', 'channel.write.own', 'monitor.read'] },
  { code: 'pricing_manager', permissions: ['pricing.read', 'pricing.write', 'pricing.publish', 'channel.read'] },
  { code: 'support_agent', permissions: ['user.read', 'user.assist', 'billing.read', 'conversation.read'] },
  { code: 'finance_auditor', permissions: ['billing.read', 'billing.refund', 'user.read', 'user.balance_adjust', 'pricing.read', 'audit.read'] },
]

const knownPermissions = new Set<string>(PERMISSIONS)
const permissionGroups = new Set(PERMISSIONS.map(p => p.split('.')[0]))

function groupLabel(t: TFunction, domain: string) {
  if (domain === '*') return t('admin:rolePermissionsCol')
  return permissionGroups.has(domain) ? t(`admin:permGroups.${domain}`, { defaultValue: domain }) : domain
}

export function permissionLabel(t: TFunction, code: string): string {
  if (code === '*') return t('admin:permWildcard')
  const base = code.replace(/\.(own|all)$/, '')
  if (!knownPermissions.has(base)) return code
  const action = t(`admin:permActions.${base}`, { defaultValue: base })
  if (base === code) return action
  return t('admin:permScopeLabel', { action, scope: t(code.endsWith('.own') ? 'admin:permScopeOwn' : 'admin:scopeAll') })
}

export function rolePermissions(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(p => typeof p === 'string') ? [...new Set<string>(value)] : null
}

export function groupPermissions(all: string[]): [string, string[]][] {
  const groups = new Map<string, string[]>()
  for (const p of all) {
    const domain = p.split('.')[0]
    groups.set(domain, [...(groups.get(domain) ?? []), p])
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
}

interface RoleDrawerProps extends EditorModeProps {
  initial?: RoleRow
  writable: boolean
  onBusyChange: (busy: boolean) => void
  onCancel: () => void
  onDone: () => void
}

export function RoleDrawer({ initial, quick, active, writable, onClose, onCancel, onDirtyChange, onExpand, onDone, onBusyChange }: RoleDrawerProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const original = initial ? rolePermissions(initial.permissions) : []
  const [code, setCode] = useState(initial?.role_code ?? '')
  const [name, setName] = useState(initial?.display_name ?? '')
  const [picked, setPicked] = useState(() => new Set(original))
  const [showCodes, setShowCodes] = useState(false)
  const permissions = useQuery({
    queryKey: qk.adminPermissions,
    queryFn: () => apiFetch<{ data: string[] }>('/admin/permissions'),
    enabled: !quick && writable,
  })
  const roles = useQuery({ ...roleOptions(), enabled: !initial && writable, staleTime: 0 })
  const duplicate = !initial && roles.data?.data.some(r => r.role_code === code.trim())
  const added = [...picked].filter(p => !original?.includes(p))
  const removed = original?.filter(p => !picked.has(p)) ?? []
  const dirty = code !== (initial?.role_code ?? '') || name !== (initial?.display_name ?? '') || added.length > 0 || removed.length > 0
  useLayoutEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const catalog = permissions.data?.data ?? []
  const extra = original?.filter(p => !catalog.includes(p) && !isManagedOwn(p)) ?? []
  const unknown = extra.filter(p => p !== '*' && !catalog.includes(p.replace(/\.(own|all)$/, '')))
  const elevated = added.filter(p => !(p.endsWith('.read') || p.endsWith('.read.own')) || (p.endsWith('.read') && (original?.includes(`${p}.own`) || original?.includes(`${p}.all`))))
  const valid = writable && original && permissions.isSuccess && (initial || (roles.isSuccess && !roles.isFetching)) && !duplicate &&
    !unknown.some(p => picked.has(p)) && dirty && code.trim() !== '' && picked.size > 0
  const save = useMutation({
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: () => apiFetch('/admin/roles', { method: 'POST', body: {
      role_code: code.trim(), display_name: name.trim(), permissions: [...picked],
    } }),
    onSuccess: () => { onDone(); onClose() },
  })
  const submit = () => {
    if (!valid || save.isPending) return
    if (!elevated.length) return save.mutate()
    confirm({ title: t('admin:workspaceRoleGrant'), confirmLabel: t('admin:workspaceRoleGrant'),
      description: <>
        <p>{t('admin:workspaceRoleGrantHint', { code: code.trim() })}</p>
        <ul className="mt-2 space-y-1.5">
          {elevated.map(p => <li key={p} className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium text-foreground">{permissionLabel(t, p)}</span>
            <code>{p}</code>
          </li>)}
        </ul>
      </>,
      onConfirm: () => save.mutate() })
  }
  const setScoped = (base: string, mode: 'none' | 'own' | 'all') => setPicked(previous => {
    const next = new Set(previous)
    next.delete(base)
    next.delete(`${base}.own`)
    next.delete(`${base}.all`)
    if (mode === 'all') next.add(base)
    else if (mode === 'own') next.add(`${base}.own`)
    return next
  })
  const toggle = (items: string[]) => setPicked(previous => {
    const next = new Set(previous)
    const remove = items.every(p => next.has(p) || (SCOPED_OWN.has(p) && next.has(`${p}.all`)))
    for (const p of items) {
      if (SCOPED_OWN.has(p)) {
        next.delete(`${p}.own`)
        next.delete(`${p}.all`)
      }
      if (remove) next.delete(p)
      else next.add(p)
    }
    return next
  })
  const permissionCount = (
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground">
      <span>{t('admin:permPickedCount', { n: picked.size })}</span>
      <Switch label={t('admin:permShowCodes')} checked={showCodes} onChange={setShowCodes}
        className="min-h-9 items-center gap-2 max-md:min-h-11 [&>span:first-child>span]:text-xs [&>span:last-child]:mt-0" />
    </div>
  )
  const codeHint = (p: string) => showCodes && permissionLabel(t, p) !== p
    ? <code className="min-w-0 font-mono text-xs font-normal text-muted-foreground [overflow-wrap:anywhere]">{p}</code> : undefined
  const tags = (items: string[]) => <div className="flex min-w-0 flex-wrap gap-1.5">
    {items.map(p => <Badge key={p} variant="muted" title={p} className="flex-wrap rounded-lg whitespace-normal [overflow-wrap:anywhere]">
      {permissionLabel(t, p)}{codeHint(p)}
    </Badge>)}
  </div>
  if (quick && initial) return (
    <Drawer open title={`${t('admin:workspaceRoleSummary')} · ${code}`} description={name} onClose={onClose}
      footer={<>
        <Button variant="outline" onClick={onClose}>{t('common:close')}</Button>
        {writable && original && <Button onClick={onExpand}>{t('admin:workspaceRoleEdit')}<ArrowUpRight aria-hidden className="size-4" /></Button>}
      </>}>
      {!original ? <Alert tone="warning">{t('admin:workspaceRoleInvalid')}</Alert> : <>
        {permissionCount}
        {groupPermissions(original).map(([domain, items]) => <FieldGroup key={domain} title={groupLabel(t, domain)}>{tags(items)}</FieldGroup>)}
      </>}
    </Drawer>
  )
  return (
    <WorkspacePanel id="roles-edit" labelledBy={initial ? 'roles-tabs-edit' : 'roles-tabs-create'} dataSlot="role-workspace"
      active={active} onEscape={save.isPending ? undefined : onCancel}
      icon={<ShieldCheck aria-hidden className="mt-1 size-5 text-primary-ink" />}
      title={initial ? t('admin:roleEdit', { code }) : t('admin:roleCreate')} description={t('admin:roleDrawerDesc')}
      hint={!writable ? t('common:readOnlyHint') : dirty ? t('admin:regUnsaved') : undefined}
      aside={<GuidedSummaryCard title={t('admin:workspaceRoleSummary')} className="[overflow-wrap:anywhere]">
        <GuidedSummaryRow label={t('admin:roleCode')} value={code.trim() || '—'} mono />
        <GuidedSummaryRow label={t('admin:roleName')} value={name.trim() || '—'} />
        {[{ label: t('admin:workspaceRoleAdded'), items: added }, { label: t('admin:workspaceRoleRemoved'), items: removed }].map(({ label, items }) => (
          <div key={label} className="space-y-2 border-t border-border pt-3">
            <p className="text-xs font-medium">{label} · {items.length}</p>
            {tags(items)}
          </div>
        ))}
        {elevated.length > 0 && <p className="text-xs leading-5 text-warning-ink">{t('admin:workspaceRoleRisk')}</p>}
      </GuidedSummaryCard>}
      footer={<>
        <Button variant="ghost" disabled={save.isPending} onClick={onCancel}>{t('common:cancel')}</Button>
        <Button disabled={!valid} loading={save.isPending} onClick={submit}>{t(initial ? 'admin:workspaceRoleSave' : 'common:create')}</Button>
      </>}>
      {dialog}
      <div className="form-sections @container/permissions" inert={save.isPending || !writable}>
        <FieldGroup title={t('common:basicInfo')}>
          {!initial && writable && permissions.isSuccess && catalog.length > 0 && (() => {
            const labels: Record<string, string> = {
              ops_readonly: t('admin:roleTplOpsReadonly'),
              channel_owner: t('admin:roleTplChannelOwner'),
              pricing_manager: t('admin:roleTplPricing'),
              support_agent: t('admin:roleTplSupport'),
              finance_auditor: t('admin:roleTplFinance'),
            }
            const applyTemplate = (tplCode: string, tplPerms: readonly TemplatePermission[]) => {
              if (code.trim() === '') setCode(tplCode)
              if (name.trim() === '') setName(labels[tplCode] ?? tplCode)
              const filtered = tplPerms.filter(p => catalog.includes(p) || (isManagedOwn(p) && catalog.includes(p.slice(0, -4))))
              setPicked(new Set(filtered))
            }
            return (
              <div className="mb-3 space-y-1.5" data-slot="role-templates">
                <p className="text-xs font-medium text-muted-foreground">{t('admin:roleTemplates')}</p>
                <div className="flex flex-wrap gap-1.5">
                  {ROLE_TEMPLATES.map(tpl => (
                    <Button key={tpl.code} type="button" size="xs" variant="outline"
                      onClick={() => applyTemplate(tpl.code, tpl.permissions)}>
                      {labels[tpl.code]}
                    </Button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{t('admin:roleTemplatesHint')}</p>
              </div>
            )
          })()}
          <div className="grid gap-3 @min-[26rem]/permissions:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="rcode">{t('admin:roleCode')}</Label>
              <Input id="rcode" className="font-mono" value={code} disabled={!!initial} placeholder="ops_readonly"
                aria-invalid={duplicate} onChange={e => setCode(e.target.value)} />
              {duplicate && <p role="alert" className="text-xs text-destructive-ink">{t('admin:workspaceRoleDuplicate')}</p>}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="rname">{t('admin:roleName')}</Label>
              <Input id="rname" value={name} onChange={e => setName(e.target.value)} />
            </div>
          </div>
          {!initial && roles.isError && <ErrorState message={describeError(roles.error)} onRetry={() => void roles.refetch()} />}
        </FieldGroup>
        <FieldGroup title={t('admin:rolePermissions')}>
          {permissionCount}
          {permissions.isError ? <ErrorState message={describeError(permissions.error)} onRetry={() => void permissions.refetch()} />
            : permissions.isPending ? <LoadingState /> : <>
              {extra.length > 0 && <div className="space-y-2 rounded-lg bg-warning-subtle p-3 text-xs text-warning-ink">
                <p>{t(unknown.length ? 'admin:workspaceRoleUnknown' : 'admin:workspaceRoleScoped')}</p>
                {extra.map(p => <Checkbox key={p} label={permissionLabel(t, p)} description={codeHint(p)} checked={picked.has(p)}
                  onChange={() => toggle([p])} className="me-4 min-h-11 max-w-full md:min-h-9" />)}
              </div>}
              {groupPermissions(catalog).map(([domain, items]) => <div key={domain} role="group" aria-label={groupLabel(t, domain)} className="border-t border-border pt-2">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{groupLabel(t, domain)}</h4>
                  <Button variant="ghost" size="sm" className="text-xs text-primary-ink max-md:h-11" onClick={() => toggle(items)}>{t('admin:permToggleGroup')}</Button>
                </div>
                {items.some(p => SCOPED_OWN.has(p)) && <p className="mb-1 text-xs leading-5 text-muted-foreground">{t('admin:permScopeHint')}</p>}
                <div className={cn('grid gap-x-3 @min-[28rem]/permissions:grid-cols-2', items.length >= 3 && !items.some(p => SCOPED_OWN.has(p)) && '@min-[43rem]/permissions:grid-cols-3')}>
                  {items.map(p => {
                    const label = permissionLabel(t, p)
                    if (!SCOPED_OWN.has(p)) {
                      return <Checkbox key={p} label={label} description={codeHint(p)} checked={picked.has(p)} onChange={() => toggle([p])}
                        className="min-h-11 min-w-0 py-1 md:min-h-9" />
                    }
                    const hasAll = picked.has(p) || picked.has(`${p}.all`)
                    const hasOwn = picked.has(`${p}.own`)
                    return (
                      <div key={p} className="grid min-w-0 grid-cols-[minmax(0,max-content)_auto] items-center justify-start gap-x-2">
                        <Checkbox label={label} checked={hasAll} onChange={() => setScoped(p, hasAll ? 'none' : 'all')}
                          className="min-h-11 min-w-0 py-1 md:min-h-9" />
                        <Button
                          type="button"
                          size="xs"
                          variant={hasOwn ? 'secondary' : 'ghost'}
                          aria-pressed={hasOwn}
                          aria-label={permissionLabel(t, `${p}.own`)}
                          title={`${p}.own`}
                          className={cn('shrink-0 max-md:min-h-11', hasOwn ? 'bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border' : 'text-muted-foreground')}
                          onClick={() => setScoped(p, hasOwn ? 'none' : 'own')}
                        >
                          {t('admin:permScopeOwn')}
                        </Button>
                        {showCodes && <div className="col-span-full ps-6 pb-1 leading-4">
                          {codeHint(hasOwn ? `${p}.own` : picked.has(`${p}.all`) ? `${p}.all` : p)}
                        </div>}
                      </div>
                    )
                  })}
                </div>
              </div>)}
            </>}
        </FieldGroup>
      </div>
    </WorkspacePanel>
  )
}
