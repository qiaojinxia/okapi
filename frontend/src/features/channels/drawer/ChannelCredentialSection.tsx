import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Tabs } from '@/components/ui/tabs'
import { ClientProfileEditor } from '@/features/channels/ClientProfileEditor'
import { OAuthCookieAuthCard, OAuthLoginCard, SessionKeyFields } from '@/features/channels/OAuthLoginCard'
import { supportsExtension } from '@/features/channels/types'
import { cn } from '@/lib/utils'
import { OAUTH_IMPORT_PROBLEM_KEY } from './oauth-import'
import { providerFormSpec } from './provider-form-spec'
import type { ChannelForm, OAuthInputMode } from './use-channel-form'

/// 渠道接入页的凭证区：按协议能力与当前接入方式分派渲染（浏览器授权 / SessionKey 自动授权 / 直接导入 / 静态凭证）。
export function ChannelCredentialSection({
  f,
  channel,
  rotate,
  onDone,
}: {
  f: ChannelForm
  channel: ChannelRow | undefined
  rotate: { isPending: boolean; mutate: () => void }
  onDone: () => void
}) {
  const { t } = useTranslation()
  const isEdit = channel !== undefined
  const rotating = isEdit && rotate.isPending
  const editControls = isEdit ? 'max-md:[&_input:not([type=checkbox])]:min-h-11 max-md:[&_select]:min-h-11 max-md:[&_button]:min-h-11' : undefined
  const {
    form,
    account,
    authorization,
    sessionAuth,
    accountReady,
    models,
    credential,
    setCredential,
    oauthInput,
    setOauthInput,
    sessionAuthMode,
    setSessionAuthMode,
    rotationKeyId,
    setRotationKeyId,
    settings,
    setSettings,
    controlValid,
    concurrencyValid,
    oauth,
    cookieAuth,
    importToken,
    importProblem,
    cookieProblem,
  } = f
  const formSpec = providerFormSpec(form.provider)
  const keyOptions = channel?.keys.map((key) => ({ value: String(key.id), label: `#${key.id}` })) ?? []
  const [handoffSessionKey, setHandoffSessionKey] = useState<string | undefined>(undefined)
  const authItems = [
    ...(authorization ? [{ id: 'login', label: t('admin:oauthBrowserLogin') }] : []),
    ...(sessionAuth ? [{ id: 'cookie', label: t('admin:oauthCookieAuth') }] : []),
    ...(authorization?.access_token_prefix ? [{ id: 'import', label: t('admin:oauthTokenImport') }] : []),
  ]

  const keySelector = (id: string) =>
    isEdit && channel.keys.length > 1 ? (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id}>{t('admin:oauthTokenTarget')}</Label>
        <Select
          id={id}
          disabled={rotating}
          value={rotationKeyId === undefined ? '' : String(rotationKeyId)}
          placeholder={t('admin:oauthTokenTarget')}
          onChange={(value) => setRotationKeyId(Number(value))}
          options={keyOptions}
        />
      </div>
    ) : null

  const renderBody = () => {
    if (oauth && cookieAuth) {
      return (
        <FieldGroup title={t('admin:oauthCookieTitle')} hint={t('admin:oauthCookieHint')} className={editControls}>
          {!isEdit ? (
            <SessionKeyFields
              inputId="d-session-key"
              sessionKey={credential}
              onSessionKeyChange={setCredential}
              problem={cookieProblem}
              mode={sessionAuth?.supports_setup_token ? sessionAuthMode : 'oauth'}
              onModeChange={setSessionAuthMode}
              supportsSetupToken={Boolean(sessionAuth?.supports_setup_token)}
              prefix={sessionAuth?.session_key_prefix}
            />
          ) : (
            <>
              {keySelector('d-reauthorization-key')}
              <OAuthCookieAuthCard
                provider={form.provider}
                channelId={channel.id}
                channelKeyId={rotationKeyId}
                initialSessionKey={handoffSessionKey}
                valid={controlValid && concurrencyValid && rotationKeyId !== undefined}
                onDone={() => {
                  setHandoffSessionKey(undefined)
                  onDone()
                }}
              />
            </>
          )}
        </FieldGroup>
      )
    }

    if (oauth && !importToken) {
      if (!isEdit) {
        return <FieldGroup title={t('admin:oauthLoginTitle')} hint={t('admin:channelAuthLastStep')}>{null}</FieldGroup>
      }
      return (
        <FieldGroup title={t('admin:oauthLoginTitle')} hint={t('admin:oauthLoginHint')} className={editControls}>
          {keySelector('d-reauthorization-key')}
          <OAuthLoginCard
            provider={form.provider}
            name={form.name}
            models={models}
            valid={controlValid && concurrencyValid && rotationKeyId !== undefined}
            channelId={channel.id}
            channelKeyId={rotationKeyId}
            onDone={onDone}
          />
        </FieldGroup>
      )
    }

    const rotateOnly = isEdit && !importToken
    return (
      <FieldGroup
        title={importToken ? t('admin:oauthTokenImport') : t('admin:groupCredential')}
        hint={importToken ? t('admin:oauthTokenImportHint') : rotateOnly ? undefined : t('admin:groupCredentialHint')}
        className={cn(editControls,
          rotateOnly && 'gap-1.5 [&>div:first-child]:sr-only',
          isEdit && importToken && authItems.length > 1 && '[&_[data-slot=field-group-title]]:sr-only',
        )}
      >
        {importToken && keySelector('d-rotation-key')}
        <div className={isEdit ? 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1.5' : 'flex items-end gap-2'}>
          <div className={isEdit ? 'contents' : 'flex min-w-0 flex-1 flex-col gap-1.5'}>
            <Label htmlFor="d-cred" className={isEdit ? 'col-span-full' : undefined}>{isEdit ? t('admin:rotateCredential') : t('admin:credential')}</Label>
            <Input
              id="d-cred"
              type={isEdit || importToken ? 'password' : 'text'}
              readOnly={rotating}
              autoComplete="off"
              value={credential}
              placeholder={importToken ? 'sk-ant-oat01-…' : formSpec.credentialPlaceholder}
              aria-invalid={importProblem !== null || undefined}
              aria-describedby={importProblem !== null ? 'd-cred-problem' : rotateOnly ? 'd-cred-hint' : undefined}
              onChange={(e) => setCredential(e.target.value)}
            />
            {importProblem !== null && (
              <div className={cn('flex flex-wrap items-center gap-2', isEdit && 'col-span-full')}>
                <p id="d-cred-problem" role="alert" className="text-xs text-destructive-ink">
                  {t(OAUTH_IMPORT_PROBLEM_KEY[importProblem])}
                </p>
                {importProblem === 'session_key' && sessionAuth && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => {
                      if (isEdit) {
                        setHandoffSessionKey(credential)
                        setCredential('')
                      }
                      setOauthInput('cookie')
                    }}
                  >
                    {t('admin:oauthSwitchToCookieAuth')}
                  </Button>
                )}
              </div>
            )}
            {formSpec.credentialHintKey && (
              <p className={cn('text-xs text-muted-foreground', isEdit && 'col-span-full')}>{t(formSpec.credentialHintKey)}</p>
            )}
          </div>
          {isEdit && (
            <Button
              variant="outline"
              className="col-start-2 row-start-2"
              aria-busy={rotating || undefined}
              disabled={
                !accountReady ||
                credential.trim() === '' ||
                importProblem !== null ||
                rotating ||
                (importToken && channel.keys.length > 1 && rotationKeyId === undefined)
              }
              onClick={() => rotate.mutate()}
            >
              {rotating ? t('admin:channelRotating') : t('admin:rotate')}
            </Button>
          )}
        </div>
        {rotateOnly && <p id="d-cred-hint" className="text-xs leading-5 text-muted-foreground">{t('admin:groupCredentialHint')}</p>}
      </FieldGroup>
    )
  }

  return (
    <>
      {authItems.length > 1 && (
        <fieldset data-slot="channel-auth-method" disabled={rotating} className="flex min-w-0 max-w-full disabled:opacity-60">
          <Tabs
            ariaLabel={t('admin:oauthInputMethod')}
            active={oauthInput}
            items={authItems}
            onChange={(mode) => {
              const next = mode as OAuthInputMode
              setHandoffSessionKey(undefined)
              setOauthInput(next)
              setCredential('')
              if (!isEdit && next === 'import') {
                setSettings((s) => ({
                  ...s,
                  extensions: {
                    ...s.extensions,
                    ...(authorization?.import_profile ? { client_profile: authorization.import_profile } : {}),
                  },
                }))
              }
            }}
          />
        </fieldset>
      )}
      {renderBody()}
      {!isEdit &&
        supportsExtension(form.provider, 'claude_code', account.descriptor) &&
        (!oauth || importToken || cookieAuth) && (
          <ClientProfileEditor settings={settings} onChange={setSettings} />
        )}
    </>
  )
}
