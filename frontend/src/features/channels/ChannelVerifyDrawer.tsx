import { AlertTriangle, Info, Loader2, RefreshCw, ShieldCheck, ShieldX, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Drawer } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { ProviderChip, ProviderMark } from '@/features/channels/ProviderChip'
import type { ChannelRow } from '@/features/channels/types'
import { useChannelVerify } from '@/features/channels/verify/useChannelVerify'
import {
  FingerprintCard,
  ProtocolCard,
  TokenizerCard,
  VerdictBanner,
} from '@/features/channels/verify/VerifyReportCards'
import { maskAccount, maskChannelName } from '@/lib/mask'
import { cn } from '@/lib/utils'

/// 渠道模型验真抽屉：整合 L1 协议/能力探针、贝叶斯开集 Tokenizer 指纹与 L2 ModelTrace 行为指纹归因。
/// SSE 流控状态见 `verify/useChannelVerify`，各阶段报告卡片见 `verify/VerifyReportCards`。
export function ChannelVerifyDrawer({ channel, onClose }: { channel: ChannelRow; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const isZh = i18n.language.toLowerCase().startsWith('zh')
  const shownName = maskChannelName(channel.name, channel.keys.map((k) => k.account_label))
  const v = useChannelVerify(channel)

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      icon={<ProviderMark provider={channel.provider} />}
      title={t('admin:channelVerifyTitle', { name: shownName })}
      description={t('admin:channelVerifyDescription')}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            {t('admin:channelVerifyAttribution')}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t('common:close')}
            </Button>
            {v.phase === 'running' ? (
              <Button variant="outline" onClick={v.cancel}>
                <Square className="h-4 w-4" />
                {t('admin:channelVerifyStop')}
              </Button>
            ) : (
              <Button onClick={v.start} disabled={v.model === '' || !v.anyCheckSelected}>
                <ShieldCheck className="h-4 w-4" />
                {t('admin:channelVerifyStart')}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="form-sections">
        {/* 顶部渠道身份与参考库状态条 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5 text-sm">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ProviderChip provider={channel.provider} compact />
            <span className="font-mono text-xs text-muted-foreground tabular-nums">#{channel.id}</span>
            <span className="font-semibold">{shownName}</span>
            {v.upstreamModel !== null && v.upstreamModel !== v.model && (
              <Badge variant="muted" className="font-mono text-[11px]">
                → {v.upstreamModel}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {v.bank.data !== undefined && (
              <span data-slot="verify-bank-meta" className="inline-flex items-center gap-1.5 tabular-nums">
                <Badge variant={v.bank.data.loaded || v.bank.data.cache_exists ? 'success' : 'muted'} dot>
                  {v.bank.data.built_at
                    ? t('admin:channelVerifyBankBuilt', { date: v.bank.data.built_at.slice(0, 10) })
                    : v.bank.data.cache_exists
                      ? t('admin:channelVerifyBankCached')
                      : t('admin:channelVerifyBankOnDemand')}
                </Badge>
                <span className="hidden sm:inline">
                  {t('admin:channelVerifyTokenizerBankMeta', {
                    classes: v.bank.data.tokenizer_classes,
                    probes: v.bank.data.tokenizer_probes,
                  })}
                </span>
              </span>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={v.refreshBank.isPending || v.phase === 'running'}
              onClick={() => v.refreshBank.mutate()}
              className="h-7 px-2 text-xs"
            >
              <RefreshCw className={cn('h-3 w-3', v.refreshBank.isPending && 'animate-spin')} />
              {t('admin:channelVerifyBankRefresh')}
            </Button>
          </div>
        </div>

        {/* 验真参数与项目勾选 */}
        <div className="flex flex-col gap-3.5 rounded-xl border border-border/80 bg-muted/25 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="verify-model">{t('admin:channelTryModel')}</Label>
              <Select
                id="verify-model"
                value={v.model}
                onChange={v.setModel}
                disabled={v.phase === 'running'}
                options={channel.models.map((m) => ({ value: m, label: m }))}
              />
            </div>
            {channel.keys.length > 1 && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="verify-key">{t('admin:channelTryAccount')}</Label>
                <Select
                  id="verify-key"
                  value={v.keyId}
                  onChange={v.setKeyId}
                  disabled={v.phase === 'running'}
                  options={[
                    { value: '', label: t('admin:channelTryAnyAccount') },
                    ...channel.keys.map((k) => ({
                      value: String(k.id),
                      label: k.account_label ? `#${k.id} · ${maskAccount(k.account_label)}` : `#${k.id}`,
                    })),
                  ]}
                />
              </div>
            )}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-3">
            <label
              className={cn(
                'flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg border p-3 transition-[color,background-color,border-color]',
                v.checks.protocol ? 'border-primary/50 bg-primary-subtle' : 'border-border/75 bg-card/70 hover:bg-muted/35',
              )}
            >
              <Checkbox
                checked={v.checks.protocol}
                disabled={v.phase === 'running'}
                onChange={(checked) => v.setChecks((c) => ({ ...c, protocol: checked }))}
                label={t('admin:channelVerifyCheckProtocol')}
                description={t('admin:channelVerifyCheckProtocolDesc')}
              />
            </label>
            <label
              className={cn(
                'flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg border p-3 transition-[color,background-color,border-color]',
                v.checks.tokenizer ? 'border-primary/50 bg-primary-subtle' : 'border-border/75 bg-card/70 hover:bg-muted/35',
              )}
            >
              <Checkbox
                checked={v.checks.tokenizer}
                disabled={v.phase === 'running'}
                onChange={(checked) => v.setChecks((c) => ({ ...c, tokenizer: checked }))}
                label={t('admin:channelVerifyCheckTokenizer')}
                description={t('admin:channelVerifyCheckTokenizerDesc')}
              />
            </label>
            <label
              className={cn(
                'flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg border p-3 transition-[color,background-color,border-color]',
                v.checks.fingerprint ? 'border-primary/50 bg-primary-subtle' : 'border-border/75 bg-card/70 hover:bg-muted/35',
              )}
            >
              <Checkbox
                checked={v.checks.fingerprint}
                disabled={v.phase === 'running'}
                onChange={(checked) => v.setChecks((c) => ({ ...c, fingerprint: checked }))}
                label={t('admin:channelVerifyCheckFingerprint')}
                description={t('admin:channelVerifyCheckFingerprintDesc')}
              />
            </label>
          </div>
          <p className="text-xs text-muted-foreground">{t('admin:channelVerifyBilling')}</p>
        </div>

        {/* 运行状态条 / 错误提示 / 最终综合结论横幅 */}
        {v.phase === 'running' && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2.5 rounded-xl border border-info-subtle-border bg-info-subtle px-4 py-3 text-sm"
          >
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-info-ink" />
            <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
              {v.stageNote ?? t('admin:channelVerifyRunning')}
            </span>
          </div>
        )}

        {v.streamError !== null && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-destructive-subtle-border bg-destructive-subtle px-4 py-3 text-sm text-destructive-ink"
          >
            <ShieldX className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{v.streamError}</span>
          </div>
        )}

        {v.report !== null && <VerdictBanner report={v.report} />}

        {v.mimicActive && v.report === null && (
          <div className="flex items-start gap-2 rounded-xl border border-info-subtle-border bg-info-subtle px-3.5 py-2.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info-ink" />
            <span className="min-w-0">{t('admin:channelVerifyMimicNotice')}</span>
          </div>
        )}

        {v.stageErrors.length > 0 && v.report === null && (
          <div className="flex flex-col gap-1.5 rounded-xl border border-warning-subtle-border bg-warning-subtle px-3.5 py-2.5 text-xs">
            {v.stageErrors.map((e, i) => (
              <div key={`${e.stage}-${i}`} className="flex items-start gap-2 text-warning-ink">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  <strong>{t(`admin:channelVerifyStage_${e.stage}`, { defaultValue: e.stage })}:</strong>{' '}
                  {e.message}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* 空闲占位 */}
        {v.phase === 'idle' && v.protocol === null && v.activePosterior === null && v.fingerprint === null && (
          <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border/80 bg-muted/15 px-6 py-10 text-center">
            <ShieldCheck className="h-7 w-7 text-muted-foreground/60" />
            <p className="text-sm font-medium text-foreground">{t('admin:channelVerifyIdleTitle')}</p>
            <p className="max-w-md text-xs text-muted-foreground">{t('admin:channelVerifyIdleDesc')}</p>
          </div>
        )}

        {/* 卡片 1：L1 协议与能力探针 */}
        {v.protocol !== null && <ProtocolCard protocol={v.protocol} />}

        {/* 卡片 2：贝叶斯开集 Tokenizer 指纹 */}
        {v.activePosterior !== null && (
          <TokenizerCard
            posterior={v.activePosterior}
            report={v.tokenizer}
            liveProgress={v.tokenizerLive ? { run: v.tokenizerLive.probesRun, max: v.tokenizerLive.maxProbes } : null}
            liveVerdict={v.tokenizerLive?.verdict ?? null}
            isZh={isZh}
          />
        )}

        {/* 卡片 3：ModelTrace L2 行为指纹归因 */}
        {(v.samples.length > 0 || v.fingerprint !== null) && (
          <FingerprintCard samples={v.samples} report={v.fingerprint} />
        )}
      </div>
    </Drawer>
  )
}
