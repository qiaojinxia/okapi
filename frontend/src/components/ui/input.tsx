import { cn } from '@/lib/utils'

/// 所有文本类控件共用的外观：边框 + 轻内阴影，悬停加深边框，聚焦以原生 outline 0ms 锐利落位。
export const inputClass =
  'rounded-lg border border-input bg-card text-base shadow-inset outline-none transition-[border-color,background-color] duration-150 placeholder:text-muted-foreground/65 hover:border-muted-foreground/55 focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-primary/45 aria-invalid:border-destructive/75 aria-invalid:focus-visible:border-destructive aria-invalid:focus-visible:outline-destructive/45 disabled:cursor-not-allowed disabled:opacity-60 read-only:bg-muted/40 md:text-sm'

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
