import { LockKeyhole } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Input, Label } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { validRatio } from './model-config'
import type { pricingDisabledReason } from './model-pricing-availability'

interface ModelRateFieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabledReason: ReturnType<typeof pricingDisabledReason>
}

export function ModelRateField({ id, label, value, onChange, placeholder, disabledReason }: ModelRateFieldProps) {
  const { t } = useTranslation()
  const invalid = !(placeholder && !value.trim()) && !validRatio(value)
  return <div className="flex min-w-0 flex-col gap-1.5">
    <Label htmlFor={id} className={cn('text-[13px] leading-5 [overflow-wrap:anywhere]', disabledReason ? 'text-muted-foreground' : 'text-foreground')}>{label}</Label>
    <div className="relative mt-auto">
      <Input id={id} value={value} inputMode="decimal" placeholder={placeholder} disabled={Boolean(disabledReason)}
        aria-invalid={invalid || undefined} aria-describedby={disabledReason ? `${id}-reason` : undefined}
        className={cn('peer pl-7 tabular-nums placeholder-shown:pl-2.5 placeholder:text-xs max-md:h-11', disabledReason && 'bg-muted/60 text-muted-foreground disabled:opacity-100')}
        onChange={event => onChange(event.target.value)} />
      <span aria-hidden className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-sm text-muted-foreground peer-placeholder-shown:hidden">×</span>
    </div>
    {disabledReason && <p id={`${id}-reason`} className="flex items-start gap-1 text-xs leading-5 text-muted-foreground">
      <LockKeyhole aria-hidden className="mt-1 size-3 shrink-0" />{t(disabledReason)}
    </p>}
  </div>
}
