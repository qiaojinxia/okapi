import { Check, Copy } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/components/ui/toast'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/// 复制到剪贴板并给出反馈。
///
/// 此前五处 `navigator.clipboard.writeText` 都是点了没任何回应——用户不知道复制成没成，
/// 往往连点三次再去粘贴。返回值 `copied` 供按钮切换成对勾 1.5s。
export function useCopy(value?: string): { copied: boolean; copy: (text: string) => Promise<boolean> } {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  const revision = useRef(0)
  useLayoutEffect(() => {
    setCopied(false)
    return () => {
      revision.current++
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [value])
  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      const request = ++revision.current
      try {
        await navigator.clipboard.writeText(text)
        if (request !== revision.current) return true
        setCopied(true)
        if (timer.current !== null) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1_500)
        return true
      } catch {
        if (request === revision.current) {
          setCopied(false)
          toast.error(t('common:copyFailed'))
        }
        return false
      }
    },
    [t],
  )
  return { copied, copy }
}

interface CopyButtonProps {
  value: string
  /// tooltip / 可访问名字；缺省"复制"。
  label?: string
  size?: 'xs' | 'sm'
  className?: string
}

/// 图标态复制按钮：贴在 request_id / 订单号 / 密钥旁边（纯 CSS 合成过渡，无 blur 与 AnimatePresence）。
export function CopyButton({ value, label, size = 'sm', className }: CopyButtonProps) {
  const { t } = useTranslation()
  const { copied, copy } = useCopy(value)
  const name = label ?? t('common:copy')
  const dim = size === 'xs' ? 'h-6 w-6' : 'h-7 w-7'
  const icon = size === 'xs' ? 'size-3.5' : 'size-4'
  return (
    <Tooltip content={copied ? t('common:copied') : name}>
      <button
        type="button"
        aria-label={name}
        onClick={(e) => {
          e.stopPropagation()
          void copy(value)
        }}
        className={cn(
          'relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md transition-[color,background-color,scale] duration-150 ease-out motion-reduce:transition-none motion-safe:enabled:active:scale-[0.96]',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
          copied ? 'bg-success-soft text-success-ink' : 'text-muted-foreground hover:bg-primary-soft hover:text-primary-ink focus-visible:bg-primary-soft focus-visible:text-primary-ink',
          dim,
          className,
        )}
      >
        <span
          aria-hidden
          className={cn(
            'inline-flex items-center justify-center transition-[opacity,scale] duration-150 ease-out motion-reduce:transition-none',
            copied ? 'scale-50 opacity-0' : 'scale-100 opacity-100',
          )}
        >
          <Copy className={icon} />
        </span>
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-0 inline-flex items-center justify-center text-success-ink transition-[opacity,scale] duration-150 ease-out motion-reduce:transition-none',
            copied ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
          )}
        >
          <Check className={icon} />
        </span>
        <span role="status" className="sr-only">{copied ? t('common:copied') : ''}</span>
      </button>
    </Tooltip>
  )
}

/// 可复制的等宽文本（ID / 前缀 / 链接）：文本 + 复制按钮成组。
export function CopyText({
  value,
  display,
  className,
  mono = true,
  wrap = false,
}: {
  value: string
  /// 展示文本（如截短的 ID）；缺省显示完整值。
  display?: React.ReactNode
  className?: string
  mono?: boolean
  wrap?: boolean
}) {
  return (
    <span className={cn('inline-flex min-w-0 gap-1', wrap ? 'max-w-full items-start' : 'items-center', className)}>
      <span className={cn(wrap ? 'min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]' : 'truncate', mono && 'font-mono text-xs')} title={value}>
        {display ?? value}
      </span>
      <CopyButton value={value} size="xs" />
    </span>
  )
}
