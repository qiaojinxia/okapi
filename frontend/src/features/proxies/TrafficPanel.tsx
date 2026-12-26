import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { TimeChart } from '@/components/ui/time-chart'
import { byteScale, formatBytes, formatCount } from '@/features/monitor/format'
import { useStatsAvailable } from '@/hooks/use-auth'
import { chartColor } from '@/lib/chart'
import { describeError } from '@/lib/i18n'
import { proxyOptions, proxyTrafficOptions } from './options'
import type { ProxyTraffic, TrafficRange, TrafficResp } from './types'

const RANGES: TrafficRange[] = ['1h', '24h', '7d']

/// 范围内每个桶都给一个点（没流量的桶补 0），图上才看得出空闲时段。
function buckets(resp: TrafficResp, selected: ProxyTraffic[]) {
  const step = resp.bucket_secs
  const now = Math.floor(Date.now() / 1000)
  const first = Math.floor((now - resp.span_secs) / step) * step
  const last = Math.floor(now / step) * step
  const sums = new Map<number, { up: number; down: number }>()
  for (const proxy of selected) {
    for (const p of proxy.points) {
      const sum = sums.get(p.t) ?? { up: 0, down: 0 }
      sum.up += p.up_bytes
      sum.down += p.down_bytes
      sums.set(p.t, sum)
    }
  }
  const points: { t: number; up: number; down: number }[] = []
  for (let t = first; t <= last; t += step) {
    const sum = sums.get(t)
    points.push({ t, up: sum?.up ?? 0, down: sum?.down ?? 0 })
  }
  return points
}

/// 出口代理流量：上下行趋势与各代理汇总。数据每分钟落库一次，最多保留 7 天。
export function TrafficPanel() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const [range, setRange] = useState<TrafficRange>('24h')
  const [proxy, setProxy] = useState('')
  const statsAvailable = useStatsAvailable()
  const traffic = useQuery({ ...proxyTrafficOptions(range), enabled: statsAvailable, retry: false })
  const names = useQuery(proxyOptions())
  const labels = new Map(names.data?.map(({ id, name }) => [id, name]))
  const nameOf = (id: number) => labels.get(id) ?? `#${id}`
  const ids = new Set(labels.keys())
  for (const row of traffic.data?.proxies ?? []) ids.add(row.proxy_id)
  if (proxy !== '') ids.add(Number(proxy))

  const toolbar = (
    <div className="grid min-w-0 grid-cols-1 items-center gap-3 sm:flex sm:flex-wrap sm:justify-end">
      <Select
        aria-label={t('admin:proxyTrafficProxy')}
        value={proxy}
        onChange={setProxy}
        placeholder={t('admin:proxyTrafficAll')}
        options={Array.from(ids, (id) => ({ value: String(id), label: nameOf(id) }))}
        className="w-full min-w-0 sm:w-48 [&_select]:min-w-0 max-md:[&_select]:h-11"
      />
      <Segmented
        size="field"
        className="max-sm:w-full max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1.5"
        ariaLabel={t('admin:proxyTrafficRange')}
        value={range}
        onChange={setRange}
        options={RANGES.map((value) => ({ value, label: t(`admin:proxyTrafficRange_${value}`) }))}
      />
    </div>
  )

  if (!statsAvailable) {
    return <EmptyState title={t('charts:statisticsUnavailable')} />
  }
  if (traffic.isError) {
    return (
      <>
        {toolbar}
        <ErrorState message={describeError(traffic.error)} onRetry={() => void traffic.refetch()} />
      </>
    )
  }
  if (traffic.isPending || traffic.isPlaceholderData) {
    return (
      <>
        {toolbar}
        {traffic.isPlaceholderData ? <LoadingState /> : <TableSkeleton rows={6} cols={5} />}
      </>
    )
  }

  const rows = [...traffic.data.proxies].sort(
    (a, b) => b.up_bytes + b.down_bytes - (a.up_bytes + a.down_bytes),
  )
  const selected = proxy === '' ? rows : rows.filter((r) => String(r.proxy_id) === proxy)
  const empty = selected.length === 0 && proxy !== '' ? (
    <EmptyState
      title={t('admin:proxyTrafficSelectedEmpty', { name: nameOf(Number(proxy)) })}
      action={
        <Button variant="outline" className="max-md:min-h-11" onClick={() => setProxy('')}>
          {t('admin:proxyTrafficShowAll')}
        </Button>
      }
    />
  ) : null
  if (rows.length === 0) {
    return (
      <>
        {toolbar}
        {empty ?? <EmptyState title={t('admin:proxyTrafficEmpty')} hint={t('admin:proxyTrafficEmptyHint')} />}
      </>
    )
  }

  const total = selected.reduce(
    (sum, r) => ({ up: sum.up + r.up_bytes, down: sum.down + r.down_bytes, requests: sum.requests + r.requests }),
    { up: 0, down: 0, requests: 0 },
  )
  const points = empty ? [] : buckets(traffic.data, selected)
  const scale = byteScale(points.flatMap((p) => [p.up, p.down]))
  const format = (n: number) => `${formatCount(n, locale)} ${scale.unit}`
  const data = points.map((p) => ({
    bucket: dayjs.unix(p.t).format('YYYY-MM-DD HH:mm'),
    down: scale.scale(p.down),
    up: scale.scale(p.up),
  }))
  return (
    <>
      {toolbar}
      <div className="min-h-0 !flex-1 !shrink overflow-y-auto pr-0.5">
        <div className="flex flex-col gap-4 pb-1">
          {empty ?? <Card className="space-y-3 p-3.5 sm:p-5">
            <dl className="grid grid-cols-3 gap-x-3 gap-y-1 border-b border-border pb-3 [overflow-wrap:anywhere]">
              <Total label={t('admin:proxyTrafficDown')} value={formatBytes(total.down, locale)} />
              <Total label={t('admin:proxyTrafficUp')} value={formatBytes(total.up, locale)} />
              <Total label={t('admin:proxyTrafficRequests')} value={formatCount(total.requests, locale)} />
            </dl>
            <TimeChart
              stacked
              defaultType="area"
              data={data}
              unit={scale.unit}
              format={format}
              label={t('admin:proxyTrafficChart')}
              partialBucket={data.at(-1)?.bucket}
              series={[
                { key: 'down', label: t('admin:proxyTrafficDown'), color: chartColor(0) },
                { key: 'up', label: t('admin:proxyTrafficUp'), color: chartColor(1) },
              ]}
            />
            <p className="text-xs text-muted-foreground">{t('admin:proxyTrafficBasis')}</p>
          </Card>}
          <Table wrapperClassName="max-h-none" className="max-sm:[&_:is(td,th)]:px-1.5 max-[22.5rem]:[&_:is(td,th)]:px-1 max-sm:[&_td]:whitespace-normal">
            {proxy !== '' && <caption className="caption-top border-b border-border/65 px-3 py-2 text-left text-sm font-medium">
              {t('admin:proxyTrafficByProxy')}
            </caption>}
            <THead>
              <Tr>
                <Th>{t('admin:proxyName')}</Th>
                <Th numeric>{t('admin:proxyTrafficDown')}</Th>
                <Th numeric>{t('admin:proxyTrafficUp')}</Th>
                <Th numeric>{t('admin:proxyTrafficTotal')}</Th>
                <Th numeric>{t('admin:proxyTrafficRequests')}</Th>
              </Tr>
            </THead>
            <TBody>
              {rows.map((r) => {
                const active = String(r.proxy_id) === proxy
                return (
                  <Tr key={r.proxy_id} selected={active}>
                    <Td>
                      <button
                        type="button"
                        aria-pressed={active}
                        title={nameOf(r.proxy_id)}
                        className="max-w-56 cursor-pointer truncate rounded-sm text-left font-medium underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 outline-none transition-colors hover:text-primary-ink hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 max-sm:max-w-[18vw]"
                        onClick={() => setProxy(active ? '' : String(r.proxy_id))}
                      >
                        {nameOf(r.proxy_id)}
                      </button>
                    </Td>
                    <Td numeric>{formatBytes(r.down_bytes, locale)}</Td>
                    <Td numeric>{formatBytes(r.up_bytes, locale)}</Td>
                    <Td numeric className="font-medium">{formatBytes(r.up_bytes + r.down_bytes, locale)}</Td>
                    <Td numeric>{formatCount(r.requests, locale)}</Td>
                  </Tr>
                )
              })}
            </TBody>
          </Table>
        </div>
      </div>
    </>
  )
}

function Total({ label, value }: { label: string; value: string }) {
  return (
    <div className="row-span-2 grid min-w-0 grid-cols-1 grid-rows-subgrid">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-base font-semibold tracking-tight text-foreground tabular-nums sm:text-xl">{value}</dd>
    </div>
  )
}
