import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AuditSearch } from '@/routes/admin.audit'
import { DateFilterBar } from '@/components/date-filter-bar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DateTimeRangePicker } from '@/components/ui/date-range'
import { Input } from '@/components/ui/input'
import { Toolbar } from '@/components/ui/page'
import { Select } from '@/components/ui/select'
import { type AuditDraft, EMPTY_AUDIT_DRAFT, HOURS, fromSearch } from './audit-utils'

interface AuditFilterBarProps {
  search: AuditSearch
  narrow: boolean
  actionOptions: { value: string; label: string }[]
  hasAnyFilter: boolean
  onSubmit: (draft: AuditDraft) => void
  onReset: () => void
}

/// 独立持有 6 个筛选框草稿状态，键入时不触发下方审计明细表格重渲染。
export function AuditFilterBar({
  search,
  narrow,
  actionOptions,
  hasAnyFilter,
  onSubmit,
  onReset,
}: AuditFilterBarProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<AuditDraft>(() => fromSearch(search))
  const [advanced, setAdvanced] = useState(() => !!(search.actor || search.q || search.ip || search.trace_id))
  useEffect(() => setDraft(fromSearch(search)), [search])

  const advancedCount = [draft.actor, draft.q, draft.ip, draft.trace_id].filter((v) => v.trim()).length
  const showAdvanced = !narrow || advanced

  const hoursLabel = (h: number) =>
    h < 168 ? t('admin:auditHours', { n: h }) : t('admin:lastDays', { days: h / 24 })

  const handleEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      onSubmit(draft)
    }
  }

  const handleReset = () => {
    setDraft(EMPTY_AUDIT_DRAFT)
    onReset()
  }

  return (
    <Toolbar
      filtersClassName="@container gap-2 max-md:[--control-height:2.75rem]"
      filters={
        <>
          <div className="grid w-full min-w-0 grid-cols-1 gap-2 @xl:grid-cols-[4fr_5fr] @min-[54rem]:grid-cols-[4fr_5fr_5fr_7fr]">
            <Select
              id="au-action"
              className="min-w-0 max-md:[&>select]:h-11"
              aria-label={t('admin:auditAction')}
              value={draft.action}
              onChange={(v) => setDraft((d) => ({ ...d, action: v }))}
              placeholder={t('admin:auditActionAll')}
              options={actionOptions}
            />
            <Input
              id="au-target"
              className="min-w-0 max-md:h-11"
              aria-label={t('admin:auditTarget')}
              title={t('admin:auditTargetPlaceholder')}
              value={draft.target}
              placeholder={t('admin:auditTargetPlaceholder')}
              onChange={(e) => setDraft((d) => ({ ...d, target: e.target.value }))}
              onKeyDown={handleEnter}
            />
            {narrow && (
              <button
                type="button"
                className="disclosure-trigger flex aria-expanded:text-primary-ink"
                aria-expanded={advanced}
                aria-controls={advanced ? 'audit-people audit-source' : undefined}
                onClick={() => setAdvanced((value) => !value)}
              >
                {t('admin:logsMoreFilters')}
                {advancedCount > 0 && <Badge>{advancedCount}</Badge>}
              </button>
            )}
            {showAdvanced && (
              <div id="audit-people" className="contents">
                <Input
                  id="au-actor"
                  className="min-w-0 font-mono placeholder:font-sans max-md:h-11"
                  aria-label={t('admin:auditActor')}
                  title={t('admin:auditActorPlaceholder')}
                  value={draft.actor}
                  placeholder={t('admin:auditActorPlaceholder')}
                  onChange={(e) => setDraft((d) => ({ ...d, actor: e.target.value }))}
                  onKeyDown={handleEnter}
                />
                <Input
                  id="au-keyword"
                  className="min-w-0 max-md:h-11"
                  aria-label={t('admin:auditKeywordPlaceholder')}
                  title={t('admin:auditKeywordPlaceholder')}
                  value={draft.q}
                  placeholder={t('admin:auditKeywordPlaceholder')}
                  onChange={(e) => setDraft((d) => ({ ...d, q: e.target.value }))}
                  onKeyDown={handleEnter}
                />
              </div>
            )}
          </div>
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
            {showAdvanced && (
              <div id="audit-source" className="grid min-w-0 grow basis-[27rem] grid-cols-1 gap-2 @xl:grid-cols-[3fr_2fr]">
                <Input
                  id="au-ip"
                  className="min-w-0 font-mono placeholder:font-sans max-md:h-11 md:px-2"
                  aria-label="IP"
                  title={t('admin:auditIpPlaceholder')}
                  value={draft.ip}
                  placeholder={t('admin:auditIpPlaceholder')}
                  onChange={(e) => setDraft((d) => ({ ...d, ip: e.target.value }))}
                  onKeyDown={handleEnter}
                />
                <Input
                  id="au-trace"
                  className="min-w-0 font-mono placeholder:font-sans max-md:h-11 md:px-2"
                  aria-label={t('admin:auditTraceId')}
                  title={t('admin:auditTracePlaceholder')}
                  value={draft.trace_id}
                  placeholder={t('admin:auditTracePlaceholder')}
                  onChange={(e) => setDraft((d) => ({ ...d, trace_id: e.target.value }))}
                  onKeyDown={handleEnter}
                />
              </div>
            )}
            <div className="flex min-w-0 grow items-end gap-2 max-sm:flex-wrap">
              <DateFilterBar
                className="max-sm:contents md:@max-5xl:[&_[role=group]_button]:px-1.5 md:@max-5xl:[&_[role=group]_button]:text-xs md:@max-5xl:[&_[aria-haspopup=dialog]]:px-2.5 md:@max-5xl:[&_[aria-haspopup=dialog]]:text-xs"
                regionLabel={t('admin:logsRange')}
                ariaLabel={t('admin:logsRange')}
                options={HOURS.map((h) => ({ value: h, label: hoursLabel(h) }))}
                value={draft.from ? -1 : draft.hours}
                onChange={(h) => onSubmit({ ...draft, hours: h, from: '', to: '' })}
                custom={
                  <DateTimeRangePicker
                    value={{ from: draft.from, to: draft.to }}
                    onApply={(next) => onSubmit({ ...draft, from: next.from, to: next.to })}
                    onClear={() => onSubmit({ ...draft, from: '', to: '' })}
                    fromId="au-from"
                    toId="au-to"
                    fromLabel={t('admin:auditFrom')}
                    toLabel={t('admin:auditTo')}
                    label={t('admin:logsCustomRange')}
                    applyLabel={t('admin:logsApplyRange')}
                    untilNowLabel={t('admin:logsUntilNow')}
                    hint={t('admin:logsLocalTime')}
                    invalidMessage={t('admin:logsInvalidRange')}
                  />
                }
              />
              <div className="ms-auto flex shrink-0 items-center gap-2">
                <Button className="px-3.5" onClick={() => onSubmit(draft)}>
                  {t('common:search')}
                </Button>
                {hasAnyFilter && (
                  <Button variant="ghost" className="px-2.5" onClick={handleReset} title={t('admin:auditResetFilters')}>
                    <RotateCcw className="size-3.5" />
                    {t('admin:auditResetFilters')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </>
      }
    />
  )
}
