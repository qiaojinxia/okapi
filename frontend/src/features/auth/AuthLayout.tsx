import { Link } from '@tanstack/react-router'
import { CheckCircle2, Languages, Moon, Sun } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLockup } from '@/components/brand'
import { NoticeCenter } from '@/components/notice-center'
import { PoweredBy } from '@/components/powered-by'
import { Button } from '@/components/ui/button'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { switchLanguage } from '@/lib/i18n'
import { useTheme } from '@/lib/theme'

/// 认证页外壳：大屏左侧克制的品牌说明面，右侧表单卡；
/// 窄屏收成单列，品牌只剩顶部一行。
///
/// 此前登录页是一张裸卡片漂在灰底中央，与"开源里最好看"的定位（DESIGN §9.1）
/// 不相称；品牌面不是装饰——它回答了未登录访客的第一个问题"这是什么站"。
export function AuthLayout({
  title,
  subtitle,
  children,
  footer,
  mobileFooter,
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
  /// 卡片下方常驻的次级导航（如「返回登录」）：所有宽度都显示。
  footer?: React.ReactNode
  /// 只在单列时显示：大屏时同一链接已在品牌面底部（如「价格」）。
  mobileFooter?: React.ReactNode
}) {
  const { t, i18n } = useTranslation()
  const theme = useTheme()
  const points = [t('auth:heroPoint1'), t('auth:heroPoint2'), t('auth:heroPoint3')]
  const check = (on: boolean) => (on ? '✓' : undefined)

  useEffect(() => {
    document.title = title ? `${title} · Okapi` : 'Okapi'
  }, [title])

  return (
    <div className="grid min-h-dvh grid-cols-1 bg-background lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside className="relative hidden border-r border-border bg-sidebar lg:flex lg:flex-col lg:justify-between lg:p-12">
        <BrandLockup size="lg" />

        <div className="flex max-w-md flex-col gap-6">
          <h2 className="text-3xl font-semibold tracking-tight text-balance">
            {t('auth:heroTitle')}
          </h2>
          <p className="text-base leading-7 text-muted-foreground">{t('auth:heroSubtitle')}</p>
          <ul className="flex flex-col gap-3">
            {points.map((p) => (
              <li key={p} className="flex items-start gap-2.5 text-sm leading-6 text-foreground/90">
                <CheckCircle2 aria-hidden className="mt-1 h-4 w-4 shrink-0 text-primary" />
                <span>{p}</span>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs">
          <Link
            to="/pricing"
            className="inline-flex items-center font-medium text-muted-foreground underline-offset-4 outline-none transition-[color] hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            {t('pricing:title')}
          </Link>
        </p>
      </aside>

      <div className="flex min-w-0 flex-col">
        <header className="flex h-14 items-center justify-between gap-1 px-5 lg:justify-end">
          <span className="lg:hidden">
            <BrandLockup />
          </span>
          {/* 公告在登录前就要看得到：停服 / 维护通知对还没登录的人同样成立 */}
          <span className="ml-auto flex items-center lg:ml-0"><NoticeCenter /></span>
          <Menu
            align="end"
            className="min-w-44"
            trigger={
              <Button
                variant="ghost"
                size="icon"
                className="h-11 w-11 text-muted-foreground hover:text-foreground md:h-9 md:w-9"
                aria-label={t('common:language')}
              >
                <Languages aria-hidden className="h-4 w-4" />
              </Button>
            }
          >
            <MenuLabel>{t('common:language')}</MenuLabel>
            <MenuItem onSelect={() => void switchLanguage('zh-CN')} trailing={check(i18n.language === 'zh-CN')}>
              {t('common:langZh')}
            </MenuItem>
            <MenuItem onSelect={() => void switchLanguage('en')} trailing={check(i18n.language === 'en')}>
              {t('common:langEn')}
            </MenuItem>
          </Menu>
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11 text-muted-foreground hover:text-foreground md:h-9 md:w-9"
            aria-label={t('common:theme')}
            onClick={theme.toggle}
          >
            {theme.resolved === 'dark' ? <Sun aria-hidden className="h-4 w-4" /> : <Moon aria-hidden className="h-4 w-4" />}
          </Button>
        </header>

        <main className="flex flex-1 flex-col items-center justify-center gap-4 px-4 pb-12">
          <div className="w-full max-w-md animate-fade-up">
            <div className="mb-6 flex flex-col gap-1.5">
              <h1 className="text-2xl font-semibold tracking-tight text-balance">{title}</h1>
              {subtitle !== undefined && (
                <p className="text-sm text-muted-foreground">{subtitle}</p>
              )}
            </div>
            {children}
          </div>
          {footer !== undefined && (
            <div className="w-full max-w-md text-center text-xs text-muted-foreground">
              {footer}
            </div>
          )}
          {/* 大屏时同样的链接已在品牌面底部，只在单列时显示，避免一页两个同名链接 */}
          {mobileFooter !== undefined && (
            <div className="w-full max-w-md text-center text-xs text-muted-foreground lg:hidden">
              {mobileFooter}
            </div>
          )}
        </main>
        <footer className="flex justify-center px-4 pb-6">
          <PoweredBy />
        </footer>
      </div>
    </div>
  )
}
