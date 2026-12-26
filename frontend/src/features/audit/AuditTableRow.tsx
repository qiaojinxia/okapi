import dayjs from 'dayjs'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { RowExpander } from '@/components/ui/row-expander'
import { Td, Tr } from '@/components/ui/table'
import {
  type AuditRow,
  actionTone,
  formatActorKind,
  formatActorLabel,
  rowIp,
  summarizeDetail,
} from './audit-utils'

interface AuditTableRowProps {
  row: AuditRow
  expanded: boolean
  narrow: boolean
  detailId: string
  onSelect: (id: number) => void
}

export const AuditTableRow = memo(function AuditTableRow({
  row,
  expanded,
  narrow,
  detailId,
  onSelect,
}: AuditTableRowProps) {
  const { t } = useTranslation()
  const ip = rowIp(row)
  const actor = formatActorLabel(row, t)
  const kind = formatActorKind(row, t)
  const timeText = dayjs(row.created_at).format('MM-DD HH:mm:ss')

  return (
    <Tr
      className="cursor-pointer"
      selected={expanded}
      aria-expanded={expanded}
      onClick={() => onSelect(row.id)}
    >
      <Td className="px-1 text-muted-foreground">
        <RowExpander open={expanded} name={String(row.id)} controls={detailId} onToggle={() => onSelect(row.id)} />
      </Td>
      {narrow ? (
        <>
          <Td className="px-1 py-1">
            <div className="flex w-[calc(100cqw-11.25rem)] max-w-64 flex-col items-start gap-0.5">
              <Badge variant={actionTone(row.action)} className="rounded-md whitespace-normal [overflow-wrap:anywhere] min-[360px]:font-mono max-[360px]:px-1">
                {row.action}
              </Badge>
              <span className="max-w-full truncate text-xs text-muted-foreground" title={row.target ?? ''}>
                {row.target ?? '—'}
              </span>
            </div>
          </Td>
          <Td className="px-1 py-1">
            <span className="block max-w-26 truncate font-medium" title={row.actor}>{actor}</span>
            <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">{timeText}</span>
          </Td>
        </>
      ) : (
        <>
          <Td className="whitespace-nowrap font-mono text-xs text-muted-foreground tabular-nums">
            {timeText}
          </Td>
          <Td>
            <div className="flex flex-col leading-tight">
              <span className="max-w-40 truncate">{actor}</span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {kind} {row.actor !== 'anon' ? row.actor : ''}
              </span>
            </div>
          </Td>
          <Td>
            <Badge variant={actionTone(row.action)} className="font-mono">{row.action}</Badge>
          </Td>
          <Td className="max-w-44 truncate font-mono text-xs" title={row.target ?? ''}>{row.target ?? '—'}</Td>
        </>
      )}
      <Td className="max-w-56 text-xs text-muted-foreground">
        <span className="block max-w-56 truncate">{summarizeDetail(row, t)}</span>
      </Td>
      <Td className="font-mono text-xs whitespace-nowrap text-muted-foreground">{ip ?? '—'}</Td>
    </Tr>
  )
})
