import { cn } from '@/lib/utils'

/// 所有文本类控件共用的外观：边框 + 轻内阴影，悬停加深边框，聚焦以原生 outline 0ms 锐利落位。
export const inputClass = [
  'rounded-lg border border-input bg-card text-base shadow-inset placeholder:text-muted-foreground/93 md:text-sm',
  'transition-[border-color,background-color] duration-150 ease-out enabled:not-focus-visible:not-aria-invalid:hover:border-muted-foreground motion-reduce:transition-none',
  'focus-visible:border-ring focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring',
  'aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
  'disabled:cursor-not-allowed disabled:border-input disabled:bg-muted/40 disabled:opacity-60 [&[readonly]]:bg-muted/40',
].join(' ')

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
