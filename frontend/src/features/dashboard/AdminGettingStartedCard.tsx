import { Link } from '@tanstack/react-router'
import { ArrowRight, CheckCircle2, Circle, Rocket } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { useDashboardInventory } from './data'

/// 管理端冷启动引导：仅当站点尚无渠道或尚无已定价模型时出现在运营概览顶部，
/// 把「接入渠道 → 发布模型定价 → 配置分组与套餐 → 试用验证」四步直接串成闭环。
export function AdminGettingStartedCard() {
  const { t } = useTranslation()
  const inventory = useDashboardInventory()
  if (!inventory.isSuccess) return null

  const { channels, models } = inventory.data
  if (channels.total > 0 && models.priced > 0) return null

  const steps = [
    {
      key: 'channel',
      done: channels.total > 0,
      title: t('admin:adminOnboardingStep1Title'),
      desc: t('admin:adminOnboardingStep1Desc'),
      action: t('admin:adminOnboardingStep1Action'),
      to: '/admin/channels' as const,
      search: { tab: 'create' as const },
    },
    {
      key: 'pricing',
      done: models.priced > 0,
      title: t('admin:adminOnboardingStep2Title'),
      desc: t('admin:adminOnboardingStep2Desc'),
      action: t('admin:adminOnboardingStep2Action'),
      to: '/admin/pricing' as const,
      search: undefined,
    },
    {
      key: 'groups',
      done: false,
      title: t('admin:adminOnboardingStep3Title'),
      desc: t('admin:adminOnboardingStep3Desc'),
      action: t('admin:adminOnboardingStep3Action'),
      to: '/admin/groups' as const,
      search: undefined,
    },
    {
      key: 'verify',
      done: false,
      title: t('admin:adminOnboardingStep4Title'),
      desc: t('admin:adminOnboardingStep4Desc'),
      action: t('admin:adminOnboardingStep4Action'),
      to: '/portal/playground' as const,
      search: undefined,
    },
  ]

  return (
    <Card data-slot="admin-onboarding" className="border-primary-subtle-border bg-primary-subtle">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary-soft text-primary-ink">
            <Rocket className="h-4 w-4" aria-hidden />
          </span>
          {t('admin:adminOnboardingTitle')}
        </CardTitle>
        <CardDescription>{t('admin:adminOnboardingDesc')}</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {steps.map((step) => (
            <div
              key={step.key}
              className={cn(
                'flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-[color,background-color,border-color]',
                step.done
                  ? 'border-success-subtle-border bg-success-subtle'
                  : 'border-border/80 bg-card',
              )}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {step.done ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-success-ink" aria-hidden />
                  ) : (
                    <Circle className="h-4 w-4 shrink-0 text-muted-foreground/60" aria-hidden />
                  )}
                  <span className={step.done ? 'text-muted-foreground line-through' : 'text-foreground'}>
                    {step.title}
                  </span>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">{step.desc}</p>
              </div>
              <Link
                to={step.to}
                search={step.search as never}
                className={cn(
                  buttonVariants({ variant: step.done ? 'ghost' : 'outline', size: 'sm' }),
                  'self-start',
                )}
              >
                {step.action}
                <ArrowRight className="h-3.5 w-3.5" aria-hidden />
              </Link>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}
