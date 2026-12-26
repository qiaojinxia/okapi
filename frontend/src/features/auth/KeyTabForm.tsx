import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { PasswordInput } from '@/components/ui/password-input'
import { apiFetch, setKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { focusFirstField } from './auth-session'

interface KeyTabFormProps {
  busy: boolean
  error: string | null
  onBusyChange: (busy: boolean) => void
  onErrorChange: (error: string | null) => void
}

export function KeyTabForm({ busy, error, onBusyChange, onErrorChange }: KeyTabFormProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [key, setKeyInput] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const clearFieldError = (name: string) =>
    setFieldErrors((prev) => (name in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name)) : prev))

  const submitKey = async () => {
    if (!key.trim()) {
      const next = { key: t('auth:apiKeyRequired') }
      setFieldErrors(next)
      focusFirstField(next)
      return
    }
    setFieldErrors({})
    onBusyChange(true)
    onErrorChange(null)
    try {
      await apiFetch('/api/me', { key: key.trim() })
      setKey(key.trim())
      await navigate({ to: '/portal' })
    } catch (err) {
      onErrorChange(describeError(err))
    } finally {
      onBusyChange(false)
    }
  }

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submitKey()
      }}
    >
      <Field label={t('common:apiKey')} htmlFor="key" error={fieldErrors.key}>
        <PasswordInput
          id="key"
          autoComplete="off"
          aria-invalid={Boolean(fieldErrors.key) || undefined}
          value={key}
          placeholder={t('common:apiKeyPlaceholder')}
          className="font-mono"
          onChange={(e) => {
            clearFieldError('key')
            setKeyInput(e.target.value)
          }}
        />
      </Field>
      {error && <Alert tone="destructive">{error}</Alert>}
      <Button type="submit" size="lg" loading={busy}>
        {t('common:login')}
      </Button>
    </form>
  )
}
