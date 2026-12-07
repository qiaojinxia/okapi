import { Search, X } from 'lucide-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { inputClass } from '@/components/ui/input'
import { cn } from '@/lib/utils'

interface SearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  value: string
  onChange: (value: string) => void
  /// 回车提交（服务端检索的页面用；纯前端过滤的页面不传）。
  onSubmit?: () => void
  /// 点击右侧清空按钮时额外触发（服务端检索的页面用于在清空草稿的同时清除已生效查询）。
  onClear?: () => void
  /// 不画放大镜：占位文字已经说明用途、且紧挨着其他筛选控件时用。
  hideIcon?: boolean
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
  onClear,
  onKeyDown,
  hideIcon = false,
  className,
  inputClassName,
  ...props
}: SearchInputProps) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  return (
    <div className={cn('relative flex min-w-0 max-w-full items-center', className)}>
      {!hideIcon && <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground/70" />}
      <input
        ref={input}
        type="search"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (e.key === 'Enter' && onSubmit) {
            e.preventDefault()
            onSubmit()
          }
          onKeyDown?.(e)
        }}
        className={cn(
          inputClass,
          'h-9 w-full pr-8 [&::-webkit-search-cancel-button]:appearance-none',
          hideIcon ? 'pl-3.5' : 'pl-8',
          inputClassName,
        )}
        {...props}
      />
      {value !== '' && (
        <button
          type="button"
          aria-label={t('common:clear')}
          onClick={() => {
            onChange('')
            onClear?.()
            input.current?.focus({ preventScroll: true })
          }}
          className="absolute right-1 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}
