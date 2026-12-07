import { Eye, EyeOff } from 'lucide-react'
import { AnimatePresence, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input, type InputProps } from '@/components/ui/input'
import { REDUCED_FADE, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

/// 密码/密钥输入：末尾一枚"显示/隐藏"开关。
/// 粘贴 sk- 密钥时看不见自己粘了什么是登录失败的头号原因。
export function PasswordInput({
  className,
  ...props
}: Omit<InputProps, 'type'>) {
  const { t } = useTranslation()
  const reduced = useReducedMotion()
  const [show, setShow] = useState(false)
  const iconMotion = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: REDUCED_FADE }
    : {
        initial: { opacity: 0, scale: 0.25, filter: 'blur(4px)' },
        animate: { opacity: 1, scale: 1, filter: 'blur(0px)' },
        exit: { opacity: 0, scale: 0.25, filter: 'blur(4px)' },
        transition: SPRING_SNAPPY,
      }
  return (
    <div className="relative">
      <Input type={show ? 'text' : 'password'} className={cn('pr-10', className)} {...props} />
      <button
        type="button"
        aria-pressed={show}
        aria-label={show ? t('common:hidePassword') : t('common:showPassword')}
        onClick={() => setShow((v) => !v)}
        className="absolute top-1/2 right-2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,background-color,transform] duration-150 ease-out hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/70 enabled:active:scale-[0.96]"
      >
        <AnimatePresence initial={false} mode="popLayout">
          <m.span key={show ? 'hide' : 'show'} {...iconMotion} className="inline-flex items-center justify-center">
            {show ? <EyeOff aria-hidden className="h-4 w-4" /> : <Eye aria-hidden className="h-4 w-4" />}
          </m.span>
        </AnimatePresence>
      </button>
    </div>
  )
}
