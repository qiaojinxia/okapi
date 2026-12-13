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
        'inline-flex shrink-0 items-center gap-0.5 rounded-lg transition-[border-color,background-color,box-shadow] duration-150 md:border md:border-border/75 md:bg-muted/35 md:p-0.5 md:shadow-specular dark:md:bg-background/55 dark:md:shadow-none group-hover/row:md:border-border group-hover/row:md:bg-card group-hover/row:md:shadow-xs',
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
  /// 可选悬浮说明（例如按钮禁用时说明原因），不改写可访问名字。
  tooltip?: string
  onClick: () => void
  variant?: 'outline' | 'ghost' | 'destructive'
  disabled?: boolean
  loading?: boolean
  pressed?: boolean
  className?: string
}

/// 图标按钮的尺寸与配色：触屏 44px、桌面 32px；平时灰、悬停转前景色。
/// 作为菜单触发器的图标按钮（不能再包一层 Tooltip）直接用它，免得与 `IconButton` 长得不一样。
export const ICON_BUTTON_CLASS =
  'h-11 w-11 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-primary-soft aria-expanded:text-primary-ink aria-pressed:bg-primary-soft aria-pressed:text-primary-ink md:h-8 md:w-8 [&_svg]:h-4 [&_svg]:w-4'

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
  tooltip,
  onClick,
  variant = 'ghost',
  disabled = false,
  loading = false,
  pressed,
  className,
}: IconButtonProps) {
  return (
    <Tooltip content={tooltip ?? label}>
      <Button
        size="icon"
        variant={variant === 'destructive' ? 'ghost' : variant}
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        loading={loading}
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        className={cn(
          ICON_BUTTON_CLASS,
          variant === 'destructive' && 'hover:bg-destructive-soft hover:text-destructive-ink',
          className,
        )}
      >
        {!loading && <Icon aria-hidden />}
      </Button>
    </Tooltip>
  )
}
