import { cloneElement, isValidElement, useId } from 'react'
import { Label } from '@/components/ui/input'
import { cn } from '@/lib/utils'

interface FieldProps {
  label: string
  htmlFor?: string
  /// 一句话说明填什么 / 有什么后果。
  hint?: string
  /// 字段级错误（红字，替换 hint）。
  error?: string | null
  /// 预留一行错误提示高度，避免实时校验错误出现时触发表单纵向跳动。
  reserveError?: boolean
  required?: boolean
  trailing?: React.ReactNode
  className?: string
  children: React.ReactNode
}

/// 表单字段：标签 + 控件 + 说明/错误。
///
/// 把项目里重复了几十次的 `<div className="flex flex-col gap-1.5"><Label/>…</div>`
/// 收成一个组件，顺带把"错误说明放哪"这件事定下来——就放在控件正下方，
/// 而不是表单底部一句总的"参数有误"。
export function Field({ label, htmlFor, hint, error, reserveError = false, required, trailing, className, children }: FieldProps) {
  const descriptionId = useId()
  const described = htmlFor && (error || hint) && isValidElement<React.AriaAttributes & { id?: string }>(children)
    && children.props.id === htmlFor
  const control = described
    ? cloneElement(children, {
        'aria-describedby': [children.props['aria-describedby'], descriptionId].filter(Boolean).join(' '),
        'aria-invalid': error ? true : children.props['aria-invalid'],
      })
    : children
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <Label htmlFor={htmlFor}>
        {label}
        {required && <span aria-hidden className="ml-0.5 text-destructive-ink">*</span>}
      </Label>
      {trailing ? <div className="flex min-w-0 items-center gap-2">{control}{trailing}</div> : control}
      {error ? (
        <span id={descriptionId} role="alert" className="text-xs leading-5 text-destructive-ink [overflow-wrap:anywhere]">{error}</span>
      ) : hint !== undefined ? (
        <span id={descriptionId} className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{hint}</span>
      ) : reserveError ? (
        <span aria-hidden className="min-h-5 text-xs leading-5" />
      ) : null}
    </div>
  )
}
