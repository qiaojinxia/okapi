import dayjs from 'dayjs'
import { Filter } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import {
  type AuditDraft,
  type AuditRow,
  actionTone,
  detailEntries,
  formatJsonValue,
  isPlainObject,
  rowIp,
  rowUa,
  stableEqual,
} from './audit-utils'

interface AuditDetailDrawerProps {
  row: AuditRow | null
  id: string
  onClose: () => void
  actor: string
  kind: string
  onFilter: (patch: Partial<AuditDraft>) => void
}

export function AuditDetailDrawer({ row, id, onClose, actor, kind, onFilter }: AuditDetailDrawerProps) {
  const { t } = useTranslation()
  if (!row) return null
  const detail = row.detail
  const hasDiff = detail !== null && ('before' in detail || 'after' in detail)
  const hasDeleted = detail !== null && detail.deleted !== undefined && detail.deleted !== null
  const skip = new Set<string>()
  if (hasDiff) {
    skip.add('before')
    skip.add('after')
    if ('value' in detail && stableEqual(detail.value, detail.after)) skip.add('value')
  }
  if (hasDeleted) skip.add('deleted')
  const entries = detailEntries(detail, true, skip)
  const ip = rowIp(row)
  const ua = rowUa(row)
  const hasContext = row.actor_key_id != null || Boolean(row.trace_id) || Boolean(ua)

  const field = (label: string, content: React.ReactNode) => (
    <div className="min-w-0 space-y-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words text-sm">{content}</dd>
    </div>
  )

  const filterBtn = (patch: Partial<AuditDraft>) => (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      className="h-6 px-1.5 text-[11px] text-muted-foreground"
      onClick={() => onFilter(patch)}
      aria-label={t('admin:auditFilterBy')}
      title={t('admin:auditFilterBy')}
    >
      <Filter className="h-3 w-3" />
    </Button>
  )

  return (
    <Drawer open onClose={onClose} title={t('admin:auditDetailTitle')} description={t('admin:auditDetailHint')} size="lg">
      <div id={id} className="form-sections">
        <FieldGroup title={t('admin:auditRecordInfo')}>
          <dl className="grid grid-cols-2 gap-x-5 gap-y-4">
            {field(t('admin:auditRecordId'), <AuditValue value={String(row.id)} />)}
            {field(t('admin:auditTime'), dayjs(row.created_at).format('YYYY-MM-DD HH:mm:ss'))}
            {field(t('admin:auditActor'), (
              <div className="space-y-1">
                <p className="break-words [overflow-wrap:anywhere]">
                  {actor}
                  {kind && <Badge variant="muted" className="ml-2">{kind}</Badge>}
                </p>
                {row.actor !== 'anon' && (
                  <AuditValue value={row.actor} action={filterBtn({ actor: row.actor })} />
                )}
              </div>
            ))}
            {field(t('admin:auditAction'), (
              <div className="flex items-center gap-1.5">
                <Badge variant={actionTone(row.action)} className="max-w-full break-all whitespace-normal font-mono">
                  {row.action}
                </Badge>
                {filterBtn({ action: row.action })}
              </div>
            ))}
            {field(t('admin:auditTarget'), row.target
              ? <AuditValue value={row.target} action={filterBtn({ target: row.target })} />
              : '—')}
            {field('IP', ip ? <AuditValue value={ip} action={filterBtn({ ip })} /> : '—')}
          </dl>
        </FieldGroup>

        {hasContext && (
          <FieldGroup title={t('admin:auditRequestContext')}>
            <dl className="grid grid-cols-2 gap-x-5 gap-y-4">
              {row.actor_key_id != null && field(t('admin:auditActorKeyId'), <AuditValue value={String(row.actor_key_id)} />)}
              {row.trace_id && field(t('admin:auditTraceId'), <AuditValue value={row.trace_id} action={filterBtn({ trace_id: row.trace_id })} />)}
              {ua && (
                <div className="col-span-2 min-w-0 space-y-1">
                  <dt className="text-xs text-muted-foreground">{t('admin:auditUserAgent')}</dt>
                  <dd className="break-words text-sm"><AuditValue value={ua} /></dd>
                </div>
              )}
            </dl>
          </FieldGroup>
        )}

        {hasDiff && (
          <FieldGroup title={t('admin:auditDiffTitle')}>
            <AuditDiff before={detail.before} after={detail.after} />
          </FieldGroup>
        )}

        {hasDeleted && (
          <FieldGroup title={t('admin:auditDeletedSnapshot')}>
            <div className="rounded-lg border border-destructive-subtle-border bg-destructive-subtle p-3">
              <AuditValue value={formatJsonValue(detail.deleted, true)} />
            </div>
          </FieldGroup>
        )}

        <FieldGroup title={hasDiff || hasDeleted ? t('admin:auditRawDetail') : t('admin:auditDetail')}>
          {entries.length ? (
            <dl className="space-y-3">
              {entries.map(([key, value]) => (
                <div key={key} className="min-w-0 space-y-1">
                  <dt className="break-all font-mono text-xs text-muted-foreground">{key}</dt>
                  <dd className="rounded-lg border border-border/60 bg-muted/35 p-3">
                    <AuditValue value={value} />
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-sm text-muted-foreground">—</p>
          )}
        </FieldGroup>
      </div>
    </Drawer>
  )
}

function AuditDiff({ before, after }: { before: unknown; after: unknown }) {
  const { t } = useTranslation()
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))
    return (
      <div className="space-y-3">
        {keys.map((k) => {
          const oldVal = before[k]
          const newVal = after[k]
          const changed = !stableEqual(oldVal, newVal)
          return (
            <div key={k} className="min-w-0 space-y-1.5 rounded-lg border border-border/60 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium">{k}</span>
                {!changed && <Badge variant="muted" className="text-[10px]">=</Badge>}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className={changed ? 'rounded border border-destructive-subtle-border bg-destructive-subtle p-2' : 'rounded border border-border/40 bg-muted/20 p-2'}>
                  <div className="mb-1 text-[10px] font-medium text-muted-foreground">{t('admin:auditDiffBefore')}</div>
                  <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-5">{formatJsonValue(oldVal, true)}</pre>
                </div>
                <div className={changed ? 'rounded border border-success-subtle-border bg-success-subtle p-2' : 'rounded border border-border/40 bg-muted/20 p-2'}>
                  <div className="mb-1 text-[10px] font-medium text-muted-foreground">{t('admin:auditDiffAfter')}</div>
                  <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-5">{formatJsonValue(newVal, true)}</pre>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <div className="rounded-lg border border-destructive-subtle-border bg-destructive-subtle p-3">
        <div className="mb-1 text-xs font-medium text-muted-foreground">{t('admin:auditDiffBefore')}</div>
        <AuditValue value={formatJsonValue(before, true)} />
      </div>
      <div className="rounded-lg border border-success-subtle-border bg-success-subtle p-3">
        <div className="mb-1 text-xs font-medium text-muted-foreground">{t('admin:auditDiffAfter')}</div>
        <AuditValue value={formatJsonValue(after, true)} />
      </div>
    </div>
  )
}

function AuditValue({ value, action }: { value: string; action?: React.ReactNode }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs leading-6">{value}</span>
      {action}
      <CopyButton value={value} size="xs" />
    </span>
  )
}
