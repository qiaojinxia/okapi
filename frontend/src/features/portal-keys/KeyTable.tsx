import dayjs from 'dayjs'
import { ChevronRight, Ellipsis, Pencil, Power, PowerOff, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ActionGroup, IconButton, ICON_BUTTON_CLASS } from '@/components/ui/icon-button'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { useMediaQuery } from '@/hooks/use-media-query'
import { formatCount, formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import { KeyCopyButton } from './KeyCopyButton'
import { KeyUsageSparkline } from './KeyUsageSparkline'
import type { MyKey } from './api'

interface KeyTableProps {
  rows: MyKey[]
  loginId?: number
  hasSession: boolean
  restricted: boolean
  quotaSupported: boolean
  updating: boolean
  pending: ReadonlyMap<number, string>
  resetKey: string
  onUsage: (id: number) => void
  onEdit: (key: MyKey, quotaOnly: boolean) => void
  onToggle: (key: MyKey) => void
  onRemove: (key: MyKey) => void
}

export function KeyTable({ rows, loginId, hasSession, restricted, quotaSupported, updating, pending, resetKey, onUsage, onEdit, onToggle, onRemove }: KeyTableProps) {
  const { t, i18n } = useTranslation()
  const compact = useMediaQuery('(width < 48rem)')
  const amount = (v: number) => formatMoney(v, i18n.language)
  const now = dayjs()
  return <Table stickyHeader={!compact} stickyFirstColumn={!compact} scrollResetKey={resetKey} aria-label={t('portal:keys')} aria-busy={updating}
    className={compact ? 'table-fixed' : 'min-w-[1104px] table-fixed [&_th]:px-2 [&_td]:px-2 [&_td]:text-left [&_[data-slot=action-group]_button]:scroll-mx-10'}>
    {!compact && <>
      <colgroup>
        <col className="w-[136px]" /><col className="w-[76px]" /><col className="w-40" />
        <col className="w-[163px]" /><col className="w-24" /><col className="w-[88px]" />
        <col className="w-[141px]" /><col className="w-[76px]" /><col className="w-[72px]" /><col className="w-24" />
      </colgroup>
      <THead><Tr>
        <Th>{t('portal:keyName')}</Th><Th>{t('common:status')}</Th><Th>{t('portal:keyToken')}</Th>
        <Th>{t('portal:keySpendQuotaColumn')}</Th><Th>{t('portal:keyValidityColumn')}</Th>
        <Th className="text-center">{t('common:actions')}</Th><Th>{t('portal:keyTrendTitle')}</Th>
        <Th>{t('portal:keyTotalRequestsColumn')}</Th><Th>{t('portal:keyRpm')}</Th><Th>{t('portal:keyCreated')}</Th>
      </Tr></THead>
    </>}
    <TBody>{rows.map(k => {
      const current = loginId === k.id
      const progress = pending.get(k.id)
      const locked = updating || !!progress || loginId === undefined
      const enabled = k.status === 1
      const expired = k.status === 3 || (!!k.expires_at && !dayjs(k.expires_at).isAfter(now))
      const soon = enabled && !expired && !!k.expires_at && dayjs(k.expires_at).isBefore(now.add(3, 'day'))
      const limit = k.quota_mode === 1 ? k.quota_micro : null
      const left = limit != null ? Math.max(0, limit - k.used_micro) : null
      const restrictions = [k.group_override && t('portal:keyGroupPinned', { group: k.group_override }),
        k.model_allowlist?.length && t('portal:keyModelsLimited', { n: k.model_allowlist.length }),
        k.ip_allowlist?.length && t('portal:keyIpPinned', { n: k.ip_allowlist.length }),
        k.scopes?.length && t('portal:keyScopesLimited', { n: k.scopes.length })].filter(Boolean).join(' · ')
      const metadata = [`#${k.id}`, restrictions].filter(Boolean).join(' · ')
      const name = <button type="button" disabled={locked} onClick={() => onUsage(k.id)} aria-haspopup="dialog"
        aria-label={t('portal:keyUsageOpen', { name: k.name, id: k.id })} title={k.name}
        className="inline-flex h-6 min-w-0 max-w-full items-center justify-self-start gap-0.5 rounded text-left font-medium text-foreground transition-colors enabled:hover:text-primary-ink enabled:hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:h-11">
        <span className="truncate">{k.name}</span>
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 rtl:rotate-180', locked ? 'text-muted-foreground' : 'text-primary-ink')} />
      </button>
      const status = progress ? <span role="status" className="shrink-0 text-xs font-medium text-primary-ink">{progress}</span> : <Badge dot variant={expired ? 'destructive' : enabled ? 'success' : 'muted'}>
        {expired ? t('portal:keyExpired') : enabled ? t('common:enabled') : t('common:disabled')}
      </Badge>
      const session = current && <Badge variant="info" className="shrink-0">{t('portal:keyCurrentSession')}</Badge>
      const token = <div inert={locked} className="flex min-w-0 items-center gap-1">
        <code className="min-w-0 rounded bg-muted/75 px-1.5 py-0.5 font-mono text-xs text-muted-foreground max-md:break-all md:truncate" title={`${k.key_prefix}…`}>{k.key_prefix}…</code>
        <KeyCopyButton id={k.id} name={k.name} status={k.copy_status} hasSession={hasSession} />
      </div>
      const expires = <span className={cn('block text-xs leading-4 tabular-nums text-muted-foreground', expired && 'text-destructive-ink', soon && 'font-medium text-warning-ink')}>
        {k.expires_at ? <time dateTime={k.expires_at} title={dayjs(k.expires_at).format('YYYY-MM-DD HH:mm:ss')}>
          <span className="block">{compact && <span className="mr-1">{t('portal:keyExpires')}</span>}{dayjs(k.expires_at).format('YYYY-MM-DD')}</span>
          <span>{soon && compact && <span className="block">{t('portal:keyNearExpiry')}</span>}{dayjs(k.expires_at).format('HH:mm')}</span>
        </time> : t('portal:keyNoExpiry')}
      </span>
      const primary = left == null ? t('portal:keyQuotaUsed', { amount: amount(k.used_micro) }) : t('portal:keyQuotaRemaining', { amount: amount(left) })
      const detail = limit == null ? t('portal:keyUnlimited') : `${t('portal:keyQuotaUsed', { amount: amount(k.used_micro) })} / ${t('portal:keyQuotaTotal', { amount: amount(limit) })}`
      const quota = <button type="button" data-slot="key-quick-quota" disabled={locked || !quotaSupported} onClick={() => onEdit(k, true)}
        title={`${primary} · ${detail}`} aria-label={quotaSupported ? `${t('portal:keyQuotaAdjust')} · ${k.name} #${k.id} · ${primary}` : undefined} aria-haspopup={quotaSupported ? 'dialog' : undefined}
        className="group/quota flex w-full min-w-0 items-center justify-between gap-1 rounded text-left tabular-nums focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 md:whitespace-nowrap">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className={cn('block font-medium leading-6 md:truncate', !locked && quotaSupported && 'text-primary-ink underline decoration-dotted underline-offset-4 group-hover/quota:decoration-solid', left === 0 && 'text-warning-ink')}>{primary}</span>
          <span className="block text-[11px] leading-4 text-muted-foreground md:truncate">{limit == null || compact ? detail : `${amount(k.used_micro)} / ${t('portal:keyQuotaTotal', { amount: amount(limit) })}`}</span>
        </span>
        {compact && quotaSupported && <span className={cn('shrink-0 text-xs font-medium', locked ? 'text-muted-foreground' : 'text-primary-ink')}>{t('portal:keyQuotaAdjust')}</span>}
      </button>
      const actions = restricted && !current ? <span className="text-muted-foreground">—</span> : <ActionGroup label={t('common:actions')}>
        <IconButton icon={Pencil} label={t('common:edit')} disabled={locked} onClick={() => onEdit(k, false)} />
        <Menu strategy="fixed" trigger={<Button variant="ghost" size="icon" disabled={locked} className={ICON_BUTTON_CLASS} aria-label={t('common:moreActions')}><Ellipsis aria-hidden /></Button>}>
          <MenuLabel><span className="block max-w-52 truncate">#{k.id} · {k.name}</span></MenuLabel>
          <MenuItem icon={enabled ? PowerOff : Power} disabled={locked || restricted || (current && enabled)} onSelect={() => onToggle(k)}>
            {current && enabled ? t('portal:keyCurrentNoDisable') : enabled ? t('common:disable') : t('common:enable')}
          </MenuItem>
          <MenuItem icon={Trash2} disabled={locked || restricted || current} destructive onSelect={() => onRemove(k)}>
            {t(current ? 'portal:keyCurrentNoDelete' : 'common:delete')}
          </MenuItem>
        </Menu>
      </ActionGroup>
      return compact ? <Tr key={k.id}><Td className="py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">{name}{status}<span className="shrink-0 text-[11px] text-muted-foreground">#{k.id}</span></div>{actions}
        </div>
        {(current || restrictions) && <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-muted-foreground"><span className="[overflow-wrap:anywhere]">{restrictions}</span>{session}</div>}
        <div className="flex items-center justify-between gap-2">{token}<div className="shrink-0 text-right">{expires}</div></div>
        {quota}
      </Td></Tr> : <Tr key={k.id}>
        <Td title={k.name}>
          <div className="grid min-w-0 grid-cols-[minmax(0,max-content)_auto] items-center gap-x-1.5">
            {name}
            <span className="col-start-1 row-start-2 truncate text-[11px] leading-4 text-muted-foreground" title={[metadata, k.model_allowlist?.join(', '), k.ip_allowlist?.join(', '), k.scopes?.join(', ')].filter(Boolean).join('\n')}>{metadata}</span>
            {current && <div className="col-start-2 row-span-2 row-start-1 flex items-center">{session}</div>}
          </div>
        </Td>
        <Td>{status}</Td><Td>{token}</Td><Td>{quota}</Td><Td>{expires}</Td>
        <Td><div className="flex justify-center">{actions}</div></Td>
        <Td inert={locked}><KeyUsageSparkline trend={k.usage_trend} name={k.name} id={k.id} onClick={() => { if (!locked) onUsage(k.id) }} /></Td>
        <Td className="tabular-nums"><span className="block truncate" title={formatCount(k.requests, i18n.language)}>{formatCount(k.requests, i18n.language)}</span></Td>
        <Td className="text-muted-foreground tabular-nums"><span className="block truncate" title={String(k.rpm_limit ?? '—')}>{k.rpm_limit ?? '—'}</span></Td>
        <Td className="text-xs whitespace-nowrap text-muted-foreground">{dayjs(k.created_at).format('YYYY-MM-DD')}</Td>
      </Tr>
    })}</TBody>
  </Table>
}
