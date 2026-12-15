import { useMutation } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'

interface MultiplierSectionProps {
  userId: number
  current: string
  onDone: () => Promise<void>
  onDirtyChange: (dirty: boolean) => void
}

export function MultiplierSection({ userId, current, onDone, onDirtyChange }: MultiplierSectionProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string | null>(null)
  const value = draft ?? current
  const dirty = value.trim() !== current
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const parsed = Number(value)
  // 与后端同一道闸：非数字 / 负数 / 离谱值都是手滑
  const invalid = value.trim() === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > 1000

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/users/${userId}/multiplier`, {
        method: 'POST',
        body: { multiplier: value.trim() },
      }),
    onSuccess: async () => {
      toast.success(t('common:saved'))
      await onDone()
      setDraft(null)
    },
  })

  return (
    <FieldGroup title={t('admin:userMultiplier')} hint={t('admin:userMultiplierHint')}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="multiplier">{t('admin:userMultiplierLabel')}</Label>
          <Input
            id="multiplier"
            className="w-32 font-mono"
            inputMode="decimal"
            value={value}
            disabled={save.isPending}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
        <Button
          disabled={invalid || save.isPending || !dirty}
          onClick={() => save.mutate()}
        >
          {t('common:save')}
        </Button>
        <span className="pb-2 text-xs text-muted-foreground">
          {t('admin:userMultiplierPreview', { v: invalid ? '—' : `×${parsed}` })}
        </span>
      </div>
    </FieldGroup>
  )
}
