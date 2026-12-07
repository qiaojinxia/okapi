import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Field } from '@/components/ui/field'
import { OptionalSection } from '@/components/ui/optional-section'
import { OAuthLoginCard } from '@/features/channels/OAuthLoginCard'
import { ClientProfileEditor } from '@/features/channels/ClientProfileEditor'
import { ChannelEgress, NewChannelEgress } from '@/features/channels/ChannelEgress'
import { ProviderMark } from '@/features/channels/ProviderChip'
import {
  PROVIDERS,
  apiBasePlaceholder,
  needsVersionSegment,
  supportsExtension,
} from '@/features/channels/types'
import { Select } from '@/components/ui/select'
import { Tabs } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import type { ChannelForm } from './use-channel-form'
import { CredentialStatus } from './key-panels'

export const PROVIDER_LABELS: Record<string, string> = {
  anthropic_max: 'admin:providerClaudeSubscription',
  codex: 'admin:providerCodexSubscription',
}

/// 「接入信息」：名称、协议、地址、凭证 / 订阅登录、出口。
export function ConnectionSection({
  f,
  channel,
  showQuickProviders = false,
  rotate,
  onDone,
  onEgressDirtyChange,
}: {
  f: ChannelForm
  channel: ChannelRow | undefined
  /// 页内引导工作区展示带品牌图标的协议快捷卡片，同时与下方 `#d-provider` 下拉保持同步。
  showQuickProviders?: boolean
  rotate: { isPending: boolean; mutate: () => void }
  onDone: () => void
  onEgressDirtyChange?: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const isEdit = channel !== undefined
  const { form, setForm, account, authorization, accountReady, models, credential, setCredential, oauthInput, setOauthInput, rotationKeyId, setRotationKeyId, settings, setSettings, controlValid, concurrencyValid, newEgress, setNewEgress, oauth, importToken, defaultBase, endpointRequired } = f
  const providerIds = account.data?.data.length ? account.data.data.map((item) => item.id) : [...PROVIDERS]
  const providerLabel = (p: string) => (PROVIDER_LABELS[p] ? t(PROVIDER_LABELS[p]!) : p)
  const selectProvider = (v: string) => {
    setForm((prev) => ({ ...prev, provider: v }))
    setCredential('')
    setOauthInput('login')
    setSettings(({ extensions: _drop, ...s }) => s)
  }
  const baseField = <div className="flex flex-col gap-1.5">
    <Label htmlFor="d-base">{t('admin:apiBase')}</Label>
    <Input id="d-base" value={form.api_base} placeholder={defaultBase ?? apiBasePlaceholder(form.provider, account.descriptor)} required={endpointRequired}
      onChange={(e) => setForm((f) => ({ ...f, api_base: e.target.value }))} />
    {needsVersionSegment(form.provider, form.api_base, account.descriptor) && (
      <p role="note" className="text-xs text-warning">{t('admin:apiBaseVersionHint', { example: apiBasePlaceholder(form.provider, account.descriptor) })}</p>
    )}
    {/^http:\/\//i.test(form.api_base.trim()) && <p role="note" className="text-xs text-warning">{t('admin:apiBaseHttpWarning')}</p>}
    {form.provider === 'azure' && <p className="text-xs text-muted-foreground">{t('admin:azureApiBaseHint')}</p>}
    {form.provider === 'bedrock' && <p className="text-xs text-muted-foreground">{t('admin:bedrockApiBaseHint')}</p>}
    {form.provider === 'vertex' && <p className="text-xs text-muted-foreground">{t('admin:vertexApiBaseHint')}</p>}
  </div>
  return (
    <>
      <FieldGroup title={t('admin:groupBasic')} hint={t('admin:groupBasicHint')}>
        {!isEdit && showQuickProviders && (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('admin:channelQuickProviders')}</span>
            <div
              role="group"
              aria-label={t('admin:channelQuickProviders')}
              className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5"
            >
              {providerIds.map((p) => {
                const active = form.provider === p
                return (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectProvider(p)}
                    className={cn(
                      'flex min-w-0 cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-[background-color,border-color,color,box-shadow] duration-150 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
                      active
                        ? 'border-primary/50 bg-primary/[0.06] shadow-xs ring-1 ring-inset ring-primary/15'
                        : 'border-border/80 bg-card hover:border-muted-foreground/35 hover:bg-muted/30',
                    )}
                  >
                    <ProviderMark provider={p} size="sm" className="h-7 w-7 rounded-lg" />
                    <span className={cn('min-w-0 truncate text-xs', active ? 'font-semibold text-foreground' : 'font-medium text-foreground/85')}>
                      {providerLabel(p)}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="d-name">{t('admin:channelName')}</Label>
            <Input
              id="d-name"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="d-provider">{t('admin:provider')}</Label>
            {isEdit ? (
              // 协议决定请求转换路径，改了等于换渠道语义；已有渠道只读，需要换就新建
              <Input id="d-provider" value={providerLabel(form.provider)} readOnly className="opacity-60" />
            ) : (
              <Select
                id="d-provider"
                value={form.provider}
                onChange={selectProvider}
                options={providerIds.map((p) => ({ value: p, label: providerLabel(p) }))}
              />
            )}
          </div>
          {endpointRequired && <div className="sm:col-span-2">{baseField}</div>}
        </div>
      </FieldGroup>
      {(!endpointRequired || form.provider === 'bedrock' || form.provider === 'azure') && (
        <OptionalSection key={form.provider} id="channel-connection-options" title={t('admin:channelConnectionOptions')}
          summary={t(!endpointRequired && form.api_base.trim() !== '' && form.api_base.replace(/\/$/, '') !== defaultBase?.replace(/\/$/, '')
            || form.provider === 'bedrock' && settings.aws_region || form.provider === 'azure' && settings.api_version
            ? 'admin:channelOptionsCustomized' : endpointRequired ? 'admin:channelOptionsDefault' : 'admin:channelConnectionDefault')}
          hint={t('admin:channelConnectionOptionsHint')}>
          {!endpointRequired && baseField}
          {form.provider === 'codex' && <p role="note" className="text-xs leading-5 text-muted-foreground">{t('admin:codexEndpointHint')}</p>}
          {form.provider === 'bedrock' && (
            <div className="col-span-2">
              <Field
                label={t('admin:bedrockRegion')}
                htmlFor="d-aws-region"
                hint={t('admin:bedrockRegionHint')}
              >
                <Input
                  id="d-aws-region"
                  className="w-56"
                  value={settings.aws_region ?? ''}
                  placeholder="us-east-1"
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    // 空 = 从 api_base 主机名解析：删键而不是存空串
                    setSettings(({ aws_region: _drop, ...s }) =>
                      v === '' ? s : { ...s, aws_region: v },
                    )
                  }}
                />
              </Field>
            </div>
          )}
          {form.provider === 'azure' && (
            <div className="col-span-2">
              <Field
                label={t('admin:azureApiVersion')}
                htmlFor="d-api-version"
                hint={t('admin:azureApiVersionHint')}
              >
                <Input
                  id="d-api-version"
                  className="w-56"
                  value={settings.api_version ?? ''}
                  placeholder="2024-10-21"
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    // 空 = 跟随后端缺省：把键删掉，而不是存一个空串让后端去猜
                    setSettings(({ api_version: _drop, ...s }) =>
                      v === '' ? s : { ...s, api_version: v },
                    )
                  }}
                />
              </Field>
            </div>
          )}
        </OptionalSection>
      )}

      {authorization?.access_token_prefix && (
        <div data-slot="channel-auth-method" className="flex">
          <Tabs ariaLabel={t('admin:oauthInputMethod')} active={oauthInput}
            items={[{ id: 'login', label: t('admin:oauthBrowserLogin') }, { id: 'import', label: t('admin:oauthTokenImport') }]}
            onChange={(mode) => {
              setOauthInput(mode as 'login' | 'import')
              setCredential('')
              if (!isEdit && mode === 'import') setSettings((s) => ({ ...s, extensions: {
                ...s.extensions, ...(authorization.import_profile ? { client_profile: authorization.import_profile } : {}),
              } }))
            }} />
        </div>
      )}
      {oauth && !importToken ? (
        // 新建时登录授权是引导的最后一步（ChannelDrawer）：这一步没有凭证可填，说清楚登录放在后面，免得以为漏了什么。
        // 这里只管已有渠道的重新授权
        !isEdit ? <FieldGroup title={t('admin:oauthLoginTitle')} hint={t('admin:channelAuthLastStep')}>{null}</FieldGroup>
        : <FieldGroup title={t('admin:oauthLoginTitle')} hint={t('admin:oauthLoginHint')}>
          {channel.keys.length > 1 && <div>
            <Label htmlFor="d-reauthorization-key">{t('admin:oauthTokenTarget')}</Label>
            <Select id="d-reauthorization-key" value={rotationKeyId === undefined ? '' : String(rotationKeyId)}
              placeholder={t('admin:oauthTokenTarget')} onChange={(value) => setRotationKeyId(Number(value))}
              options={channel.keys.map((key) => ({ value: String(key.id), label: `#${key.id}` }))} />
          </div>}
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
      ) : (
      <FieldGroup title={importToken ? t('admin:oauthTokenImport') : t('admin:groupCredential')}
        hint={importToken ? t('admin:oauthTokenImportHint') : t('admin:groupCredentialHint')}>
        {importToken && isEdit && channel.keys.length > 1 && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="d-rotation-key">{t('admin:oauthTokenTarget')}</Label>
            <Select id="d-rotation-key" value={rotationKeyId === undefined ? '' : String(rotationKeyId)}
              placeholder={t('admin:oauthTokenTarget')} onChange={(value) => setRotationKeyId(Number(value))}
              options={channel.keys.map((key) => ({ value: String(key.id), label: `#${key.id}` }))} />
          </div>
        )}
        <div className="flex items-end gap-2">
          <div className="flex flex-1 flex-col gap-1.5">
            <Label htmlFor="d-cred">
              {isEdit ? t('admin:rotateCredential') : t('admin:credential')}
            </Label>
            <Input
              id="d-cred"
              type={importToken ? 'password' : 'text'}
              autoComplete="off"
              value={credential}
              placeholder={
                importToken ? 'sk-ant-oat01-…'
                : form.provider === 'bedrock'
                  ? 'AKIA…:SECRET[:SESSION_TOKEN]'
                  : form.provider === 'vertex'
                    ? '{"type":"service_account",…}'
                    : 'sk-...'
              }
              onChange={(e) => setCredential(e.target.value)}
            />
            {form.provider === 'bedrock' && (
              <p className="text-xs text-muted-foreground">{t('admin:bedrockCredentialHint')}</p>
            )}
            {form.provider === 'vertex' && (
              <p className="text-xs text-muted-foreground">{t('admin:vertexCredentialHint')}</p>
            )}
          </div>
          {isEdit && (
            <Button
              variant="outline"
              disabled={!accountReady || credential.trim() === '' || rotate.isPending
                || importToken && channel.keys.length > 1 && rotationKeyId === undefined}
              onClick={() => rotate.mutate()}
            >
              {t('admin:rotate')}
            </Button>
          )}
        </div>
      </FieldGroup>
      )}
      {!isEdit && supportsExtension(form.provider, 'claude_code', account.descriptor)
        && (!oauth || importToken) && (
        <ClientProfileEditor settings={settings} onChange={setSettings} />
      )}
      {isEdit && <CredentialStatus channel={channel} onDone={onDone} />}
      {/* 出口与凭证同属「接入」：订阅账号的登录、刷新、额度查询、测活都从这个出口出去 */}
      {isEdit ? <ChannelEgress channel={channel} onDone={onDone} onDirtyChange={onEgressDirtyChange} />
        : <NewChannelEgress value={newEgress} onChange={setNewEgress} />}
    </>
  )
}
