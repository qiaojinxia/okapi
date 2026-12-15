import { useTranslation } from 'react-i18next'
import { Toolbar } from '@/components/ui/page'

/// 列表条数与操作按钮同一行，表格紧跟其后。计数照页头的约定写成朴素文字。
export function ListToolbar({ total, children }: { total?: number; children: React.ReactNode }) {
  const { t } = useTranslation()
  return (
    <Toolbar
      filters={<span className="text-sm text-muted-foreground tabular-nums">{total === undefined ? '—' : t('common:totalCount', { n: total })}</span>}
      selection={children}
    />
  )
}
