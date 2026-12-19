import { Check, Circle } from 'lucide-react'
import type { ReactNode } from 'react'
import { Card } from '@/components/ui/card'
import { Steps, type StepItem } from '@/components/ui/steps'
import { cn } from '@/lib/utils'

interface GuidedWorkspaceProps {
  /// 工作区标题（供语义区域与页内卡片标题展示）。
  title: string
  description?: string
  icon?: ReactNode
  /// 标题区右侧控件（如引导模式 / 完整表单切换、重置按钮）。
  headerAction?: ReactNode
  /// 分步引导条（仅引导模式传；切到完整表单模式时可省略）。
  steps?: {
    items: StepItem[]
    active: string
    reachable: number
    onSelect: (id: string) => void
    ariaLabel: string
  }
  /// 右侧实时预览 / 检查清单侧栏（桌面端 sticky 并排，窄屏自然落在主区下方）。
  aside?: ReactNode
  wideAside?: boolean
  /// 底部固定操作栏左侧状态提示（例如当前步骤还缺哪些必填项）。
  hint?: ReactNode
  compactHeader?: boolean
  /// 底部固定操作栏动作区（上一步 / 下一步 / 创建等）。
  footer: ReactNode
  dataSlot?: string
  className?: string
  children: ReactNode
}

/// 页内引导式工作区壳子：承载复杂资源的新建与分步向导（如新建渠道、策略编排等）。
///
/// 相比窄右侧抽屉，页内工作区作为页面主内容区的一枚页签呈现：
/// - 顶部统一卡片头 + 可选分步引导条（`Steps variant="cards"`）+ 模式切换；
/// - 中部双栏布局：左侧表单分区，右侧实时摘要与就绪检查清单；
/// - 底部吸底操作栏：缺项提示与主次按钮始终可见，长表单滚动不丢操作出口。
export function GuidedWorkspace({
  title,
  description,
  icon,
  headerAction,
  steps,
  aside,
  wideAside,
  compactHeader,
  hint,
  footer,
  dataSlot = 'guided-workspace',
  className,
  children,
}: GuidedWorkspaceProps) {
  return (
    <section
      role="region"
      aria-label={title}
      data-slot={dataSlot}
      className={cn('flex min-w-0 flex-col gap-4 animate-fade-in', className)}
    >
      <Card className={cn('@container/workspace overflow-clip', compactHeader && 'flex min-h-[100cqh] flex-col [&>footer]:mt-auto')}>
        <div className={cn('flex flex-col gap-4 border-b border-border/80 bg-card px-4 py-3 sm:px-5', compactHeader && 'max-sm:sr-only')}>
          <div className="flex flex-wrap items-start justify-between gap-3 @max-[28rem]/workspace:flex-col">
            <div className="flex min-w-0 max-w-full flex-1 items-start gap-3 [&>svg]:shrink-0">
              {icon}
              <div className="flex min-w-0 flex-col gap-0.5 pt-0.5">
                <h2 className="text-[17px] leading-6 font-semibold tracking-[-0.015em] text-foreground [overflow-wrap:anywhere]">
                  {title}
                </h2>
                {description !== undefined && (
                  <p className="text-xs leading-5 text-muted-foreground">{description}</p>
                )}
              </div>
            </div>
            {headerAction !== undefined && (
              <div className="flex max-w-full flex-wrap items-center gap-2">{headerAction}</div>
            )}
          </div>
          {steps !== undefined && (
            <Steps
              variant="cards"
              ariaLabel={steps.ariaLabel}
              items={steps.items}
              active={steps.active}
              reachable={steps.reachable}
              onSelect={steps.onSelect}
            />
          )}
        </div>

        <div
          className={cn(
            'grid min-w-0 grid-cols-1 gap-4 p-3.5 sm:p-5',
            aside !== undefined && (wideAside
              ? '@min-[55rem]/workspace:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'
              : '@min-[55rem]/workspace:grid-cols-[minmax(0,1fr)_18rem]'),
          )}
        >
          <div className="min-w-0">{children}</div>
          {aside !== undefined && (
            <aside className={cn('min-w-0 self-start @min-[55rem]/workspace:sticky @min-[55rem]/workspace:top-3',
              wideAside && '@min-[55rem]/workspace:max-h-[calc(100cqh-6rem)] @min-[55rem]/workspace:overflow-y-auto @min-[55rem]/workspace:overscroll-contain @min-[55rem]/workspace:pr-1')}>{aside}</aside>
          )}
        </div>

        <footer className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-border/85 bg-card px-4 py-3 pb-[max(.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_-12px_var(--muted-fg)] sm:px-5 [&>button]:min-h-11 md:[&>button]:min-h-9">
          <p
            role="status"
            data-slot="step-hint"
            className="mr-auto min-w-0 basis-full text-xs leading-5 text-muted-foreground empty:hidden sm:basis-0 sm:flex-1"
          >
            {hint ?? ''}
          </p>
          {footer}
        </footer>
      </Card>
    </section>
  )
}

/// 引导模式下当前步骤的顶部说明条：用一句话明确这一步的目的与预期结果。
export function GuidedStepIntro({
  stepNumber,
  title,
  description,
}: {
  stepNumber: number
  title: string
  description: string
}) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-primary-subtle-border bg-primary-subtle px-4 py-3">
      <span
        aria-hidden
        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary-ink tabular-nums ring-1 ring-inset ring-primary-soft-border"
      >
        {stepNumber}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p>
      </div>
    </div>
  )
}

/// 右侧实时配置预览与就绪检查卡片：与全站次级卡片保持同一表面层次。
export function GuidedSummaryCard({
  title,
  subtitle,
  children,
  className,
}: {
  title: string
  subtitle?: string
  children: ReactNode
  className?: string
}) {
  return (
    <div
      data-slot="guided-summary"
      className={cn(
        'flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-muted/25 p-3 tabular-nums sm:gap-3 sm:p-4 dark:bg-muted/20',
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
        <h3 className="text-[13px] leading-5 font-semibold text-foreground">{title}</h3>
        {subtitle !== undefined && (
          <p className="text-xs leading-5 text-pretty text-muted-foreground">{subtitle}</p>
        )}
      </div>
      {children}
    </div>
  )
}

export function GuidedSummaryRow({
  label,
  value,
  mono = false,
}: {
  label: string
  value: ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 text-xs leading-5">
      <span className="max-w-[55%] text-muted-foreground [overflow-wrap:anywhere]">{label}</span>
      <span className={cn('min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]', mono && 'font-mono')}>
        {value}
      </span>
    </div>
  )
}

export interface GuidedChecklistItem {
  id: string
  label: string
  done: boolean
  detail?: string
  onClick?: () => void
  disabled?: boolean
}

export function GuidedChecklist({ items }: { items: GuidedChecklistItem[] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((item) => {
        const content = (
          <>
            <span
              aria-hidden
              className={cn(
                'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full',
                item.done
                  ? 'bg-success-soft text-success-ink'
                  : 'text-muted-foreground/55',
              )}
            >
              {item.done ? <Check className="h-3 w-3" strokeWidth={2.5} /> : <Circle className="h-3 w-3" />}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={cn('truncate text-xs', item.done ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                {item.label}
              </span>
              {item.detail !== undefined && (
                <span className="truncate text-[11px] text-muted-foreground">{item.detail}</span>
              )}
            </span>
          </>
        )
        if (item.onClick && !item.disabled) {
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={item.onClick}
                className="flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-[color,background-color,border-color] outline-none hover:bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {content}
              </button>
            </li>
          )
        }
        return (
          <li key={item.id} className="flex items-start gap-2 px-2 py-1.5">
            {content}
          </li>
        )
      })}
    </ul>
  )
}
