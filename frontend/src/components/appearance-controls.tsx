import { Languages, Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { switchLanguage } from '@/lib/i18n'
import { useTheme } from '@/lib/theme'

const trigger = 'size-11 text-muted-foreground hover:bg-primary-soft hover:text-primary-ink focus-visible:bg-primary-soft focus-visible:text-primary-ink aria-expanded:bg-primary-soft aria-expanded:text-primary-ink md:size-9 [&>svg]:size-[18px]'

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
            <Languages aria-hidden />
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
        <Tooltip side="bottom" content={t(theme.resolved === 'dark' ? 'common:themeLight' : 'common:themeDark')}>
          <Button variant="ghost" size="icon" className={trigger} aria-label={t('common:theme')} onClick={theme.toggle}>
            <ToggleIcon aria-hidden />
          </Button>
        </Tooltip>
      ) : (
        <Menu
          className="min-w-40 sm:min-w-44"
          trigger={
            <Button variant="ghost" size="icon" className={trigger} aria-label={t('common:theme')}>
              <ThemeIcon aria-hidden />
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
