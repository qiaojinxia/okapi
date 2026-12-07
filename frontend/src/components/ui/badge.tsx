import { type VariantProps, cva } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const badgeVariants = cva(
  'inline-flex min-h-6 max-w-full items-center gap-1 rounded-full border border-transparent px-2 py-0.5 text-xs leading-4 font-medium whitespace-nowrap',
  {
    variants: {
      variant: {
        default: 'bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border',
        success: 'bg-success-soft text-success-ink ring-1 ring-inset ring-success-soft-border',
        warning: 'bg-warning-soft text-warning-ink ring-1 ring-inset ring-warning-soft-border',
        destructive: 'bg-destructive-soft text-destructive-ink ring-1 ring-inset ring-destructive-soft-border',
        info: 'bg-info-soft text-info-ink ring-1 ring-inset ring-info-soft-border',
        muted: 'bg-muted/85 text-muted-foreground ring-1 ring-inset ring-border/60',
        outline: 'border border-border bg-transparent text-foreground',
      },
    },
    defaultVariants: { variant: 'default' },
  },
)

interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  /// 左侧状态点：状态徽章（启用 / 冷却 / 失败）比纯文字多一个可扫视的色块。
  dot?: boolean
}

export function Badge({ className, variant, dot = false, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-80" aria-hidden />}
      {children}
    </span>
  )
}
