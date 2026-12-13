import { Languages, Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { switchLanguage } from '@/lib/i18n'
import { useTheme } from '@/lib/theme'

const trigger = 'size-11 text-muted-foreground hover:text-foreground aria-expanded:bg-primary-soft aria-expanded:text-primary-ink md:size-9'

export function AppearanceControls({ themeControl }: { themeControl: 'toggle' | 'menu' }) {
  const { t, i18n } = useTranslation()
  const theme = useTheme()
  const ThemeIcon = theme.preference === 'system' ? Monitor : theme.resolved === 'dark' ? Moon : Sun
  const ToggleIcon = theme.resolved === 'dark' ? Sun : Moon

  return (
    <>
      <Menu
        className="min-w-40 sm:min-w-44"
        trigger={
          <Button variant="ghost" size="icon" className={trigger} aria-label={t('common:language')}>
            <Languages aria-hidden className="size-4" />
          </Button>
        }
      >
        <MenuLabel>{t('common:language')}</MenuLabel>
        <MenuItem onSelect={() => void switchLanguage('zh-CN')} current={i18n.language === 'zh-CN'}>
          {t('common:langZh')}
        </MenuItem>
        <MenuItem onSelect={() => void switchLanguage('en')} current={i18n.language === 'en'}>
          {t('common:langEn')}
        </MenuItem>
      </Menu>
      {themeControl === 'toggle' ? (
        <Button variant="ghost" size="icon" className={trigger} aria-label={t('common:theme')} onClick={theme.toggle}>
          <ToggleIcon aria-hidden className="size-4" />
        </Button>
      ) : (
        <Menu
          className="min-w-40 sm:min-w-44"
          trigger={
            <Button variant="ghost" size="icon" className={trigger} aria-label={t('common:theme')}>
              <ThemeIcon aria-hidden className="size-4" />
            </Button>
          }
        >
          <MenuLabel>{t('common:theme')}</MenuLabel>
          <MenuItem icon={Sun} onSelect={() => theme.setPreference('light')} current={theme.preference === 'light'}>
            {t('common:themeLight')}
          </MenuItem>
          <MenuItem icon={Moon} onSelect={() => theme.setPreference('dark')} current={theme.preference === 'dark'}>
            {t('common:themeDark')}
          </MenuItem>
          <MenuItem icon={Monitor} onSelect={() => theme.setPreference('system')} current={theme.preference === 'system'}>
            {t('common:themeSystem')}
          </MenuItem>
        </Menu>
      )}
    </>
  )
}
