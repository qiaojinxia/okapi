import { Check, Minus } from 'lucide-react'
import { cn } from '@/lib/utils'

interface CheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  /// 半选：表头全选框在"部分选中"时用，避免用户误判当前是全选还是全不选。
  indeterminate?: boolean
  disabled?: boolean
  /// 可见文字标签。
  label?: string
  description?: React.ReactNode
  /// 只给屏幕阅读器与测试用的名字，不占版面。
  /// 表格里每行一个勾选框，可见文字会把整列撑宽（且"选中 xxx"这种文案对视力用户是噪音），
  /// 但没有可访问名字又无法定位——故与 `label` 分开。
  srLabel?: string
  className?: string
}

/// 受控多选框。用真实 `input` 承载可访问性与键盘操作（Space 切换、Tab 聚焦），
/// 视觉层用纯 CSS GPU 过渡覆盖（去掉每行 Framer Motion `AnimatePresence`），大表挂载提速 5–10×。
export function Checkbox({
  checked,
  onChange,
  indeterminate = false,
  disabled = false,
  label,
  description,
  srLabel,
  className,
}: CheckboxProps) {
  const active = checked || indeterminate
  return (
    <label
      className={cn(
        'inline-flex items-center gap-2',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        className,
      )}
      // 点击不冒泡：勾选框常放在可点击的行里，勾一下不该同时触发行的展开
      onClick={(e) => e.stopPropagation()}
    >
      <span className="relative inline-flex h-4 w-4 shrink-0">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={srLabel ?? label}
          aria-checked={indeterminate ? 'mixed' : checked}
          data-indeterminate={indeterminate || undefined}
          onChange={(e) => onChange(e.target.checked)}
          className="peer h-4 w-4 cursor-inherit appearance-none rounded-[5px] border border-input-strong bg-card shadow-xs transition-[border-color,background-color,box-shadow,scale] duration-150 ease-out motion-reduce:transition-none enabled:hover:border-primary checked:border-primary checked:bg-primary checked:shadow-specular data-[indeterminate]:border-primary data-[indeterminate]:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:active:scale-[0.96] disabled:cursor-not-allowed"
        />
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-0 flex items-center justify-center text-primary-foreground transition-[opacity,scale] duration-150 ease-out motion-reduce:transition-none',
            active ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
          )}
        >
          {indeterminate ? <Minus className="h-3 w-3" /> : <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
      </span>
      {label !== undefined && <span className="min-w-0 flex-1">
        <span className="block text-sm [overflow-wrap:anywhere]">{label}</span>
        {description !== undefined && <span className="mt-1 flex flex-wrap items-center gap-1.5 font-sans text-xs text-muted-foreground">{description}</span>}
      </span>}
    </label>
  )
}
