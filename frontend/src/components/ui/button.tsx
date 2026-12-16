import { type VariantProps, cva } from 'class-variance-authority'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

// whitespace-nowrap：按钮文字永不折行（窄屏下 "Export CSV" 曾被挤成两行）——
// 空间不够该由父级工具栏换行解决，而不是让单个按钮变成两行高的方块
const buttonVariants = cva(
  [
    'relative inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg text-sm font-medium whitespace-nowrap',
    'transition-[color,background-color,border-color,box-shadow,scale] duration-150 ease-out select-none motion-reduce:transition-none',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
    'disabled:pointer-events-none disabled:opacity-50 motion-safe:not-disabled:not-aria-disabled:active:scale-[0.96]',
    '[&_svg]:shrink-0 [&>.lucide]:pointer-events-none',
  ].join(' '),
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-primary hover:bg-primary-hover hover:shadow-primary-hover',
        secondary: 'bg-muted text-foreground hover:bg-accent',
        outline:
          'border border-control-border bg-card shadow-control hover:bg-accent/55 hover:border-muted-foreground/50',
        ghost: 'hover:bg-accent/70 text-foreground',
        link: 'h-auto px-0 text-primary-ink underline-offset-4 hover:underline',
        destructive:
          'bg-destructive text-primary-foreground shadow-destructive hover:bg-destructive-hover',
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
  /// 进行中：禁用并居中叠加旋转图标，文案保持不可见占位，按钮宽度零抖动。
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
      {loading ? (
        <>
          <Loader2 aria-hidden className="absolute h-4 w-4 animate-spin" />
          <span className="inline-flex items-center justify-center gap-[inherit] opacity-0">
            {children}
          </span>
        </>
      ) : (
        children
      )}
    </button>
  )
}

export { buttonVariants }
