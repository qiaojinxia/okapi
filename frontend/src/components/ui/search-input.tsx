import { Search, X } from 'lucide-react'
import { AnimatePresence, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { inputClass } from '@/components/ui/input'
import { EASE_OUT, REDUCED_FADE } from '@/lib/motion'
import { cn } from '@/lib/utils'

interface SearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  value: string
  onChange: (value: string) => void
  /// 回车提交（服务端检索的页面用；纯前端过滤的页面不传）。
  onSubmit?: () => void
  appliedValue?: string
  onClear?: () => void
  /// 不画放大镜：占位文字已经说明用途、且紧挨着其他筛选控件时用。
  hideIcon?: boolean
  /// 聚焦前在右侧展示的快捷键角标（如 `⌘K`），输入非空或获得焦点时自动隐藏。
  shortcut?: string
  className?: string
  inputClassName?: string
}

/// 搜索框：放大镜前缀 + 非空时的清空按钮。
///
/// 列表页的搜索框此前与普通输入框长得一样，还得配一个"搜索"标签才认得出——
/// 放大镜图标本身就是标签，省下的那行让工具栏矮一档。
export function SearchInput({
  value,
  onChange,
  onSubmit,
  appliedValue,
  onClear,
  onKeyDown,
  hideIcon = false,
  shortcut,
  className,
  inputClassName,
  ...props
}: SearchInputProps) {
  const { t } = useTranslation()
  const reduced = useReducedMotion()
  const input = useRef<HTMLInputElement>(null)
  const clear = () => {
    onChange('')
    onClear?.()
    input.current?.focus({ preventScroll: true })
  }
  return (
    <div className={cn('group/search relative flex min-w-0 max-w-full items-center', className)}>
      {!hideIcon && <Search aria-hidden className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground transition-colors group-focus-within/search:text-primary-ink motion-reduce:transition-none" />}
      <input
        ref={input}
        type="search"
        enterKeyHint={onSubmit ? 'search' : undefined}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (e.key === 'Escape' && appliedValue !== undefined && !props.readOnly && (value || appliedValue)) {
            e.preventDefault()
            e.stopPropagation()
            if (value !== appliedValue) onChange(appliedValue)
            else clear()
            return
          }
          if (e.key === 'Enter' && onSubmit) {
            e.preventDefault()
            onSubmit()
          }
          onKeyDown?.(e)
        }}
        className={cn(
          inputClass,
          'h-9 w-full [&::-webkit-search-cancel-button]:appearance-none',
          shortcut && value === '' ? 'pr-12' : 'pr-9',
          hideIcon ? 'pl-3.5' : 'pl-9',
          inputClassName,
        )}
        {...props}
      />
      {value === '' && shortcut !== undefined && (
        <kbd
          aria-hidden
          className="pointer-events-none absolute right-2 hidden items-center rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 font-sans text-[10px] font-medium leading-none text-muted-foreground group-focus-within/search:hidden md:inline-flex"
        >
          {shortcut}
        </kbd>
      )}
      <AnimatePresence initial={false}>
        {value !== '' && (
          <m.button
            key="search-clear"
            type="button"
            aria-label={t('common:clear')}
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.82 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.82 }}
            transition={reduced ? REDUCED_FADE : { duration: 0.14, ease: EASE_OUT }}
            onClick={clear}
            disabled={props.disabled || props.readOnly}
            className="absolute right-0.5 flex size-8 max-h-full items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,scale] duration-150 ease-out motion-reduce:transition-none enabled:hover:bg-muted enabled:hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-safe:enabled:active:scale-[0.96] disabled:cursor-not-allowed disabled:text-muted-foreground/60"
          >
            <X aria-hidden className="size-4" />
          </m.button>
        )}
      </AnimatePresence>
    </div>
  )
}
