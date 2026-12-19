import { useTranslation } from 'react-i18next'
import { Toolbar } from '@/components/ui/page'

export const proxyTableLayout = [
  '@max-[58rem]/egress:table-fixed @max-[58rem]/egress:[&_thead]:sr-only @max-[58rem]/egress:[&_thead]:!absolute',
  '@max-[58rem]/egress:[&_tbody_tr]:grid @max-[58rem]/egress:[&_tbody_tr]:grid-cols-[minmax(0,1fr)_auto]',
  '@max-[58rem]/egress:[&_tbody_tr]:items-center @max-[58rem]/egress:[&_tbody_tr]:gap-x-3 @max-[58rem]/egress:[&_tbody_tr]:gap-y-2 @max-[58rem]/egress:[&_tbody_tr]:p-3',
  '@max-[58rem]/egress:[&_td]:h-auto @max-[58rem]/egress:[&_td]:min-w-0 @max-[58rem]/egress:[&_td]:p-0',
  '@max-[27rem]/egress:[&_[data-slot=action-group]>span]:flex-1 @max-[27rem]/egress:[&_[data-slot=action-group]_button]:w-full',
].join(' ')

/// 列表条数与操作按钮同一行，表格紧跟其后。计数照页头的约定写成朴素文字。
export function ListToolbar({ total, children }: { total?: number; children: React.ReactNode }) {
  const { t } = useTranslation()
  return (
    <Toolbar
      filtersClassName="basis-auto grow-0"
      selectionClassName="max-md:[&_button]:min-h-11"
      filters={<span className="text-[13px] text-muted-foreground tabular-nums">{total === undefined ? '—' : t('common:totalCount', { n: total })}</span>}
      selection={children}
    />
  )
}
