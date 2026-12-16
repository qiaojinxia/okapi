import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

interface ActionGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string
}

export function ActionGroup({ label, className, ...props }: ActionGroupProps) {
  return (
    <div
      data-slot="action-group"
      role="group"
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/50 shadow-specular ring-1 ring-inset ring-border/80 transition-[background-color,box-shadow] duration-150 group-hover/row:bg-card group-hover/row:ring-control-border/65 focus-within:bg-card focus-within:ring-primary-soft-border motion-reduce:transition-none md:p-[3px] dark:bg-background/60 dark:shadow-none',
        '[&_[data-slot=button]]:rounded-md',
        className,
      )}
      {...props}
    />
  )
}

interface IconButtonProps {
  icon: LucideIcon
  /// 同时用作默认 tooltip 与可访问名字——图标按钮没有可见文字，
  /// 缺了它对屏幕阅读器就是一个无名按钮。
  label: string
  mobileLabel?: string
  /// 可选悬浮说明（例如按钮禁用时说明原因），不改写可访问名字。
  tooltip?: string
  onClick: () => void
  variant?: 'outline' | 'ghost' | 'destructive'
  disabled?: boolean
  loading?: boolean
  pressed?: boolean
  className?: string
}

/// 菜单触发器和行动作用同一套尺寸，触屏 44px、桌面 32px。
export const ICON_BUTTON_CLASS = [
  'size-11 shrink-0 rounded-md text-muted-foreground md:size-8',
  'max-md:data-[caption]:size-12 max-md:data-[caption]:flex-col max-md:data-[caption]:gap-0.5',
  'max-md:data-[caption]:after:content-[attr(data-caption)] max-md:data-[caption]:after:text-[11px] max-md:data-[caption]:after:leading-4 max-md:data-[caption]:aria-busy:after:invisible',
  'hover:bg-primary-soft hover:text-primary-ink focus-visible:bg-primary-soft focus-visible:text-primary-ink',
  'aria-expanded:bg-primary-soft aria-expanded:text-primary-ink aria-pressed:bg-primary-soft aria-pressed:text-primary-ink aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-primary-soft-border',
  '[&_svg]:size-[18px] md:[&_svg]:size-4 [&_svg]:stroke-[2.25] motion-safe:[&_svg]:transition-transform motion-safe:[&_svg]:duration-150 motion-safe:hover:[&_svg]:scale-[1.06]',
].join(' ')

/// 图标动作按钮。
///
/// 表格行动作此前是一排文字按钮（停用/测试/编辑/复制/删除），在被其他列挤窄后
/// 每个按钮各占一行，行高涨到近百像素、一屏只看得到两三条记录。
/// 图标形态让五个动作回到同一行，行高恢复紧凑。
///
/// 危险动作平时与其他图标同色（灰），悬停才转红：一列里常驻五个红色垃圾桶会把
/// 视线全吸过去，也让"红 = 危险"失去警示力。
export function IconButton({
  icon: Icon,
  label,
  mobileLabel,
  tooltip,
  onClick,
  variant = 'ghost',
  disabled = false,
  loading = false,
  pressed,
  className,
}: IconButtonProps) {
  return (
    <Tooltip content={tooltip ?? label} disabledLabel={disabled && !loading && tooltip ? label : undefined}>
      <Button
        size="icon"
        variant={variant === 'destructive' ? 'ghost' : variant}
        aria-label={label}
        data-caption={mobileLabel}
        aria-pressed={pressed}
        disabled={disabled}
        loading={loading}
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        className={cn(
          ICON_BUTTON_CLASS,
          variant === 'destructive' && 'hover:bg-destructive-soft hover:text-destructive-ink focus-visible:bg-destructive-soft focus-visible:text-destructive-ink focus-visible:outline-destructive',
          className,
        )}
      >
        {!loading && <Icon aria-hidden />}
      </Button>
    </Tooltip>
  )
}
