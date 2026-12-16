import {
  ChevronRight,
  Download,
  FileCode2,
  Image as ImageIcon,
  Play,
  Send,
  Server,
  ShieldAlert,
  Wrench,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadImageAsset, formatBytes, resolveImageSrc } from './agent-images'
import { prettyArguments } from './tools'
import type { ToolCall } from './use-chat-stream'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { IconButton } from '@/components/ui/icon-button'
import { Textarea } from '@/components/ui/textarea'

/// 助手回复里的工具调用：一个调用一张可折叠卡片（与"推理过程"同为折叠展示）。
///
/// 折叠态只露出函数名 + 参数一行预览 + 状态 + 执行耗时；展开是缩进后的参数 JSON（可复制）与返回结果。
/// 内置 Agent 工具支持在 Approve 模式下「批准并执行」一键续跑；自定义工具保留原样手动回填表单。
/// `onSubmit` / `onApprove` 只在"这是最后一条助手回复且当前可发送"时传入。
export function ToolCallList({
  calls,
  streaming,
  onSubmit,
  onApprove,
  onOpenArtifact,
}: {
  calls: ToolCall[]
  streaming: boolean
  onSubmit?: (results: Record<string, string>) => void
  onApprove?: (manualOverrides: Record<string, string>) => void
  onOpenArtifact?: (path: string) => void
}) {
  const { t } = useTranslation()
  const [results, setResults] = useState<Record<string, string>>({})
  const respondable = (onSubmit !== undefined || onApprove !== undefined) && !streaming
  const pendingCalls = calls.filter((call) => call.result === undefined)
  const pendingBuiltin = pendingCalls.filter((call) => call.builtin === true)
  const pendingWriteCount = pendingBuiltin.filter((call) => call.isWrite === true).length
  const pendingPaidCount = pendingBuiltin.filter((call) => call.isPaid === true).length
  const needsElevatedWarning = pendingWriteCount > 0 || pendingPaidCount > 0
  const missingManual = pendingCalls.filter(
    (call) => (results[call.id] ?? '').trim() === '',
  ).length
  const missingCustomOnly = pendingCalls.filter(
    (call) => !call.builtin && (results[call.id] ?? '').trim() === '',
  ).length
  const waiting = respondable && pendingCalls.length > 0
  const canApprove = onApprove !== undefined && pendingBuiltin.length > 0 && missingCustomOnly === 0

  return (
    <div className="mt-2 space-y-1.5 first:mt-0" data-slot="tool-calls">
      {calls.map((call, index) => (
        <ToolCallCard
          // 流式中途有的调用还没拿到 id：按序号兜底，同名的并行调用不会撞 key
          key={call.id || `pending-${index}`}
          call={call}
          streaming={streaming}
          respondable={respondable}
          value={results[call.id] ?? ''}
          onValue={(value) => setResults((previous) => ({ ...previous, [call.id]: value }))}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
      {waiting && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <span
            className={
              needsElevatedWarning && canApprove
                ? 'inline-flex items-center gap-1.5 text-xs font-medium text-warning-ink'
                : 'text-xs text-muted-foreground'
            }
            role="status"
          >
            {canApprove ? (
              pendingWriteCount > 0 ? (
                <>
                  <ShieldAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>{t('portal:agentMcpWriteAwaitingApproval', { n: pendingWriteCount })}</span>
                </>
              ) : pendingPaidCount > 0 ? (
                <>
                  <ShieldAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>{t('portal:agentImageAwaitingApproval', { n: pendingPaidCount })}</span>
                </>
              ) : (
                t('portal:agentToolAwaitingApproval', { n: pendingBuiltin.length })
              )
            ) : missingManual > 0 ? (
              t('portal:playgroundToolWaiting', { n: missingManual })
            ) : (
              ''
            )}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {canApprove && (
              <Button size="sm" onClick={() => onApprove?.(results)}>
                <Play className="h-3.5 w-3.5" />
                {t('portal:agentToolApproveRun')}
              </Button>
            )}
            {onSubmit !== undefined && (!canApprove || missingManual === 0) && (
              <Button
                size="sm"
                variant={canApprove ? 'outline' : 'default'}
                disabled={missingManual > 0}
                onClick={() => onSubmit(results)}
              >
                <Send className="h-3.5 w-3.5" />
                {t('portal:playgroundToolSubmit')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function ToolCallCard({
  call,
  streaming,
  respondable,
  value,
  onValue,
  onOpenArtifact,
}: {
  call: ToolCall
  streaming: boolean
  respondable: boolean
  value: string
  onValue: (value: string) => void
  onOpenArtifact?: (path: string) => void
}) {
  const { t } = useTranslation()
  const pending = call.result === undefined
  const [open, setOpen] = useState(false)
  // 等结果且已生成完：展开让用户填或审查参数；有了结果 / 又在生成：折叠。用户中途手动开合不受影响
  useEffect(() => {
    setOpen(pending && !streaming && respondable)
  }, [pending, streaming, respondable])
  const args = prettyArguments(call.arguments)
  const preview = call.arguments.replace(/\s+/g, ' ').trim()
  const isRunning = call.status === 'running'
  const isError = call.status === 'error'
  const status = streaming
    ? t('portal:playgroundToolGenerating')
    : isRunning
      ? t('portal:agentToolRunning')
      : isError
        ? t('portal:agentToolError')
        : !pending
          ? t('portal:playgroundToolDone')
          : respondable
            ? t('portal:playgroundToolPending')
            : t('portal:playgroundToolSkipped')
  const badgeVariant = streaming
    ? 'muted'
    : isRunning
      ? 'info'
      : isError
        ? 'destructive'
        : pending
          ? respondable
            ? 'warning'
            : 'muted'
          : 'success'

  const images = call.images ?? []

  return (
    <div className="space-y-1.5">
      <details
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
        data-slot="tool-call"
        data-state={streaming ? 'streaming' : pending ? 'pending' : 'done'}
        className="group rounded-lg border border-border bg-background/70 text-xs"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 py-1.5 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
          {call.source === 'mcp' ? (
            <Server aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary" />
          ) : call.source === 'image' ? (
            <ImageIcon aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary" />
          ) : (
            <Wrench aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary" />
          )}
          <span className="shrink-0 font-mono font-medium text-foreground">{call.name}</span>
          {call.source === 'mcp' && (
            <Badge variant={call.isWrite ? 'warning' : 'info'} className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]">
              {call.isWrite ? t('portal:agentMcpWriteBadge') : t('portal:agentMcpBadge')}
            </Badge>
          )}
          {call.source === 'image' && (
            <Badge variant="warning" className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]">
              {t('portal:agentImageBadge')}
            </Badge>
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={preview}>
            {preview === '' && !streaming ? t('portal:playgroundToolEmptyArgs') : preview}
          </span>
          {call.durationMs !== undefined && !pending && (
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
              {call.durationMs} ms
            </span>
          )}
          <Badge variant={badgeVariant} className="shrink-0">
            {status}
          </Badge>
        </summary>
        <div className="space-y-2 border-t border-border/70 p-2.5">
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="font-medium text-muted-foreground">{t('portal:playgroundToolArgs')}</span>
              {args.text !== '' && (
                <CopyButton value={args.text} label={t('portal:playgroundToolCopyArgs')} size="xs" />
              )}
            </div>
            <pre
              className="max-h-64 overflow-auto rounded-md bg-muted/50 p-2 font-mono leading-5 whitespace-pre-wrap break-all"
              data-slot="tool-call-args"
            >
              {args.text === '' ? t('portal:playgroundToolEmptyArgs') : args.text}
            </pre>
          </div>
          {!pending && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-medium text-muted-foreground">{t('portal:playgroundToolResult')}</span>
                {call.artifactPath && onOpenArtifact && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenArtifact(call.artifactPath!)}
                  >
                    {call.source === 'image' ? (
                      <ImageIcon className="h-3 w-3" />
                    ) : (
                      <FileCode2 className="h-3 w-3" />
                    )}
                    {t('portal:agentToolOpenFile', { path: call.artifactPath })}
                  </Button>
                )}
              </div>
              <pre
                className="max-h-64 overflow-auto rounded-md bg-muted/50 p-2 font-mono leading-5 whitespace-pre-wrap break-all"
                data-slot="tool-call-result"
              >
                {call.result}
              </pre>
            </div>
          )}
          {pending && respondable && (
            <div>
              <span className="mb-1 block font-medium text-muted-foreground">
                {t('portal:playgroundToolResult')}
              </span>
              <Textarea
                rows={3}
                value={value}
                aria-label={t('portal:playgroundToolResultFor', { name: call.name })}
                placeholder={
                  call.builtin
                    ? t('portal:agentToolOverridePlaceholder')
                    : t('portal:playgroundToolResultPlaceholder')
                }
                onChange={(event) => onValue(event.target.value)}
              />
            </div>
          )}
        </div>
      </details>

      {images.length > 0 && (
        <div
          data-slot="tool-call-images"
          className={images.length > 1 ? 'grid grid-cols-1 gap-2 sm:grid-cols-2' : 'max-w-md'}
        >
          {images.map((img) => {
            const src = resolveImageSrc(img)
            const sizeLabel = formatBytes(img.sizeBytes)
            return (
              <div
                key={img.path}
                data-slot="tool-call-image"
                data-image-path={img.path}
                className="overflow-hidden rounded-xl border border-border bg-card shadow-xs"
              >
                {src ? (
                  <button
                    type="button"
                    onClick={() => onOpenArtifact?.(img.path)}
                    className="block w-full cursor-pointer bg-muted/25 outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary/70"
                  >
                    <img
                      src={src}
                      alt={img.revisedPrompt || img.path}
                      className="max-h-72 w-full object-contain"
                    />
                  </button>
                ) : (
                  <div className="flex min-h-24 items-center justify-center bg-muted/25 p-4 text-center text-xs text-muted-foreground">
                    {t('portal:agentImageExpired')}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 border-t border-border/70 px-2.5 py-1.5 text-[11px]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ImageIcon aria-hidden className="h-3 w-3 shrink-0 text-primary" />
                    <button
                      type="button"
                      onClick={() => onOpenArtifact?.(img.path)}
                      className="truncate font-mono text-foreground hover:underline"
                    >
                      {img.path}
                    </button>
                    {sizeLabel && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                        {sizeLabel}
                      </span>
                    )}
                  </div>
                  {src && (
                    <IconButton
                      icon={Download}
                      label={t('portal:agentImageDownload')}
                      onClick={() => downloadImageAsset(img.path, img)}
                      className="h-6 w-6 shrink-0"
                    />
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
