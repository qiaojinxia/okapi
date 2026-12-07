import { cn } from '@/lib/utils'

/// 所有文本类控件共用的外观：边框 + 轻阴影，悬停加深边框，聚焦主色环。
export const inputClass =
  'rounded-lg border border-input bg-card text-base shadow-xs outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-muted-foreground/65 hover:border-muted-foreground/80 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25 aria-invalid:border-destructive/75 aria-invalid:focus-visible:border-destructive aria-invalid:focus-visible:ring-destructive/20 disabled:cursor-not-allowed disabled:opacity-60 read-only:bg-muted/40 md:text-sm'

export interface InputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /// 表单默认 36px（default）；表格行内与紧凑编辑器用 32px（sm）。
  size?: 'default' | 'sm'
}

export function Input({ size = 'default', className, ...props }: InputProps) {
  return (
    <input
      className={cn(
        inputClass,
        size === 'sm' ? 'h-8 w-full px-2.5 text-base md:text-xs' : 'h-9 w-full px-3',
        className,
      )}
      {...props}
    />
  )
}

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn('text-xs font-medium text-muted-foreground', className)}
      {...props}
    />
  )
}
