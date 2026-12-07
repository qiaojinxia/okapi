import { type VariantProps, cva } from 'class-variance-authority'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

// whitespace-nowrap：按钮文字永不折行（窄屏下 "Export CSV" 曾被挤成两行）——
// 空间不够该由父级工具栏换行解决，而不是让单个按钮变成两行高的方块
const buttonVariants = cva(
  [
    'inline-flex items-center justify-center gap-2 rounded-lg text-sm font-medium whitespace-nowrap',
    'transition-[color,background-color,border-color,box-shadow,transform] duration-150 outline-none select-none',
    'focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-1 focus-visible:ring-offset-background',
    'disabled:pointer-events-none disabled:opacity-50 enabled:active:scale-[0.985]',
    '[&_svg]:shrink-0',
  ].join(' '),
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-[inset_0_1px_0_oklch(1_0_0/0.22),0_1px_2px_oklch(0_0_0/0.1),0_6px_16px_-10px_var(--primary)] hover:bg-primary/92 hover:shadow-[inset_0_1px_0_oklch(1_0_0/0.24),0_2px_6px_-1px_oklch(0_0_0/0.12),0_8px_20px_-10px_var(--primary)]',
        secondary: 'bg-accent text-foreground hover:bg-accent/75',
        outline:
          'border border-border bg-card shadow-[0_1px_2px_oklch(0.24_0.015_70/0.04)] hover:bg-accent/55 hover:border-muted-foreground/35 dark:shadow-[inset_0_1px_0_oklch(1_0_0/0.04)]',
        ghost: 'hover:bg-accent/70 text-foreground',
        link: 'h-auto px-0 text-primary underline-offset-4 hover:underline',
        destructive:
          'bg-destructive text-primary-foreground shadow-[inset_0_1px_0_oklch(1_0_0/0.2),0_1px_2px_oklch(0_0_0/0.1)] hover:bg-destructive/92',
      },
      size: {
        default: 'h-9 px-4',
        sm: 'h-8 px-3 text-xs',
        xs: 'h-7 px-2.5 text-xs',
        lg: 'h-10 px-5',
        icon: 'h-9 w-9',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /// 进行中：禁用 + 旋转图标替换掉左侧图标。比把文字换成"加载中…"更稳——
  /// 文字换掉会让按钮宽度跳动，也让用户找不到自己刚点的是哪个。
  loading?: boolean
}

export function Button({
  className,
  variant,
  size,
  type,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      data-slot="button"
      type={type ?? 'button'}
      className={cn(buttonVariants({ variant, size }), className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}
      {children}
    </button>
  )
}

export { buttonVariants }
