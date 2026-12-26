import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { Ellipsis, Power, PowerOff, ScrollText, Trash2 } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ActionGroup, ICON_BUTTON_CLASS, IconButton } from '@/components/ui/icon-button'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { Td, Tr } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { UsageCell } from '@/components/usage-cell'
import type { EntityUsage } from '@/lib/cube'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'

export interface AdminKeyRow {
  id: number
  user_id: number
  username: string
  team_id: number | null
  name: string
  key_prefix: string
  status: number
  quota_mode: number
  quota_micro: number | null
  used_micro: number
  model_allowlist: string[] | null
  group_override: string | null
  ip_allowlist: string[] | null
  scopes?: string[] | null
  rpm_limit: number | null
  max_concurrency: number | null
  expires_at: string | null
  last_used_at: string | null
  created_at: string
}

interface AdminKeyTableRowProps {
  row: AdminKeyRow
  compact: boolean
  locale: string
  disabled: boolean
  showActions: boolean
  canManage: boolean
  canReadLogs: boolean
  usageEnabled: boolean
  usageData?: EntityUsage
  usageUnavailable: boolean
  onToggle: (row: AdminKeyRow) => void
  onDelete: (row: AdminKeyRow) => void
}

function renderExpiry(expiresAt: string | null) {
  if (expiresAt === null) return <span className="text-muted-foreground">—</span>
  const at = dayjs(expiresAt)
  // 已过期红、七天内到期黄：到期的 key 会静默失败，站长要先于用户看到
  const tone = at.isBefore(dayjs()) ? 'destructive' : at.diff(dayjs(), 'day') <= 7 ? 'warning' : 'muted'
  return <Badge variant={tone}>{at.format('YYYY-MM-DD')}</Badge>
}

export const AdminKeyTableRow = memo(function AdminKeyTableRow({
  row: k,
  compact,
  locale,
  disabled,
  showActions,
  canManage,
  canReadLogs,
  usageEnabled,
  usageData,
  usageUnavailable,
  onToggle,
  onDelete,
}: AdminKeyTableRowProps) {
  const { t } = useTranslation()
  const status = (
    <Badge dot variant={k.status === 1 ? 'success' : 'muted'}>
      {k.status === 1 ? t('common:enabled') : t('common:disabled')}
    </Badge>
  )
  const logLink = canReadLogs && (
    <Tooltip content={t('admin:keyViewLogs')}>
      <Link
        to="/admin/logs"
        search={{ api_key_id: k.id, hours: 168 }}
        className={cn('inline-flex items-center justify-center focus-visible:outline-2 focus-visible:outline-ring', ICON_BUTTON_CLASS)}
        aria-label={t('admin:keyViewLogs')}
      >
        <ScrollText aria-hidden />
      </Link>
    </Tooltip>
  )
  const lastUsed = k.last_used_at ? dayjs(k.last_used_at).format('MM-DD HH:mm') : '—'
  const recent = usageEnabled && <UsageCell usage={usageData} unavailable={usageUnavailable} link={{ api_key_id: k.id }} />
  const name = k.name || '—'

  if (compact) {
    return (
      <Tr>
        <Td className="space-y-1.5 py-2 [overflow-wrap:anywhere]" data-slot="admin-key-summary">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 font-medium">{name}</span>
            {status}
            {showActions && (
              <ActionGroup label={t('common:actions')}>
                {logLink}
                {canManage && (
                  <Menu
                    strategy="fixed"
                    trigger={
                      <Button variant="ghost" size="icon" disabled={disabled} className={ICON_BUTTON_CLASS} aria-label={t('common:moreActions')}>
                        <Ellipsis aria-hidden />
                      </Button>
                    }
                  >
                    <MenuLabel>
                      <span className="block max-w-52 [overflow-wrap:anywhere]">#{k.id} · {name} · {k.username}</span>
                    </MenuLabel>
                    <MenuItem icon={k.status === 1 ? PowerOff : Power} disabled={disabled} onSelect={() => onToggle(k)}>
                      {t(k.status === 1 ? 'common:disable' : 'common:enable')}
                    </MenuItem>
                    <MenuItem icon={Trash2} destructive disabled={disabled} onSelect={() => onDelete(k)}>
                      {t('common:delete')}
                    </MenuItem>
                  </Menu>
                )}
              </ActionGroup>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <Link to="/admin/users" search={{ q: k.username }} className="min-h-6 text-primary-ink underline decoration-dotted underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">
              {k.username}
            </Link>
            <span className="text-muted-foreground">#{k.id}</span>
            <code className="rounded bg-muted px-1.5 py-0.5">{k.key_prefix}…</code>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{t('admin:keyLastUsed')} {lastUsed}</span>
            <span>{t('admin:keyExpires')} {renderExpiry(k.expires_at)}</span>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs tabular-nums">
            <span>{t('portal:keyUsed')} {formatMoney(k.used_micro, locale)}</span>
            <span>{t('portal:keyRpm')} {k.rpm_limit ?? '—'}</span>
          </div>
          {recent}
          {(k.group_override || k.model_allowlist?.length || k.ip_allowlist?.length || k.scopes?.length) ? (
            <div className="flex flex-wrap gap-1 text-xs">
              {k.group_override && <Link to="/admin/groups" className="text-primary-ink">{k.group_override}</Link>}
              {!!k.model_allowlist?.length && <details><summary>{t('admin:keyModelsLimited', { n: k.model_allowlist.length })}</summary>{k.model_allowlist.join(', ')}</details>}
              {!!k.ip_allowlist?.length && <details><summary>{t('admin:keyIpLimited', { n: k.ip_allowlist.length })}</summary>{k.ip_allowlist.join(', ')}</details>}
              {!!k.scopes?.length && <details><summary>{t('admin:keyScopesLimited', { n: k.scopes.length })}</summary>{k.scopes.join(', ')}</details>}
            </div>
          ) : null}
        </Td>
      </Tr>
    )
  }

  return (
    <Tr>
      <Td className="font-mono text-muted-foreground tabular-nums">{k.id}</Td>
      <Td className="max-w-40 truncate font-medium" title={k.username}>
        <Link
          to="/admin/users"
          search={{ q: k.username }}
          className="rounded-sm outline-none hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
        >
          {k.username}
        </Link>
      </Td>
      <Td>
        <div className="flex flex-col">
          <span className="max-w-40 truncate" title={k.name}>
            {k.name || '—'}
          </span>
          {/* 限模型 / 覆盖分组 / 限 IP 是排查"为什么这把 key 打不通"的直接线索 */}
          {(k.model_allowlist?.length || k.group_override || k.ip_allowlist?.length || k.scopes?.length) && (
            <span className="flex flex-wrap gap-1 pt-0.5">
              {k.group_override && (
                <Link to="/admin/groups" className="inline-flex">
                  <Badge variant="muted" className="hover:border-primary/40 hover:text-foreground">
                    {k.group_override}
                  </Badge>
                </Link>
              )}
              {k.model_allowlist && k.model_allowlist.length > 0 && (
                <Badge variant="muted" title={k.model_allowlist.join(', ')}>
                  {t('admin:keyModelsLimited', { n: k.model_allowlist.length })}
                </Badge>
              )}
              {k.ip_allowlist && k.ip_allowlist.length > 0 && (
                <Badge variant="muted" title={k.ip_allowlist.join(', ')}>
                  {t('admin:keyIpLimited', { n: k.ip_allowlist.length })}
                </Badge>
              )}
              {k.scopes && k.scopes.length > 0 && (
                <Badge variant="muted" title={k.scopes.join(', ')}>
                  {t('admin:keyScopesLimited', { n: k.scopes.length })}
                </Badge>
              )}
            </span>
          )}
        </div>
      </Td>
      <Td className="whitespace-nowrap">
        <code className="inline-block rounded bg-muted/75 px-1.5 py-0.5 font-mono text-xs text-muted-foreground ring-1 ring-inset ring-border/50">
          {k.key_prefix}…
        </code>
      </Td>
      <Td>{status}</Td>
      <Td numeric>{formatMoney(k.used_micro, locale)}</Td>
      {usageEnabled && <Td className="whitespace-nowrap">{recent}</Td>}
      <Td numeric>{k.rpm_limit ?? '—'}</Td>
      <Td>{renderExpiry(k.expires_at)}</Td>
      <Td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{lastUsed}</Td>
      {showActions && (
        <Td>
          <div className="flex items-center justify-end gap-0.5">
            <ActionGroup label={t('common:actions')}>
              {logLink}
              {canManage && (
                <>
                  <IconButton
                    icon={k.status === 1 ? PowerOff : Power}
                    disabled={disabled}
                    label={k.status === 1 ? t('common:disable') : t('common:enable')}
                    onClick={() => onToggle(k)}
                  />
                  <IconButton
                    icon={Trash2}
                    label={t('common:delete')}
                    variant="destructive"
                    disabled={disabled}
                    onClick={() => onDelete(k)}
                  />
                </>
              )}
            </ActionGroup>
          </div>
        </Td>
      )}
    </Tr>
  )
})
