import { useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow, ChannelSettings } from '@/features/channels/types'
import { Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { AllowedClientsEditor } from '@/features/channels/AllowedClientsEditor'
import { ClientProfileEditor } from '@/features/channels/ClientProfileEditor'
import { CodexClientEditor } from '@/features/channels/CodexClientEditor'
import {
  defaultResponsesNative,
  isStaticKeyProvider,
  speaksOpenAi,
  supportsExtension,
  TOOL_LOSS_POLICIES,
} from '@/features/channels/types'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { TagInput } from '@/components/ui/tag-input'
import type { ChannelForm } from './use-channel-form'
import { ExtraHeadersEditor, InjectFieldsEditor } from './request-editors'
import { AdvancedRoutesEditor } from './AdvancedRoutesEditor'
import { ChannelBehaviorDryRun } from './ChannelBehaviorDryRun'
import { RequestOverridesEditor } from './RequestOverridesEditor'
import { StatusCodeMappingEditor, validErrorStatus } from './StatusCodeMappingEditor'

export function behaviorSettingsValid(settings: ChannelSettings) {
  const mappings = Object.entries(settings.status_code_mapping ?? {})
  return mappings.every(([from, to]) => validErrorStatus(from) && validErrorStatus(String(to)))
    && new Set(mappings.map(([from]) => from.trim())).size === mappings.length
    && (settings.request_overrides ?? []).every((rule) =>
      rule.op !== 'return_error' || rule.status === undefined || validErrorStatus(String(rule.status)),
    )
}

export type BehaviorIssue = 'codes' | 'headers' | 'inject' | 'routes'

/// 「请求与计费行为」（只在编辑时有）：客户端模拟、思考内容、按响应模型计费、请求改写。
export function BehaviorSection({ f, channel, clientsOpen, clientsOnly, modelMappingValid, onIssueChange }: {
  clientsOnly?: boolean
  f: ChannelForm
  channel: ChannelRow
  clientsOpen?: boolean
  modelMappingValid: boolean
  onIssueChange: (issue: BehaviorIssue | null) => void
}) {
  const { t } = useTranslation()
  const { form, settings, setSettings, account, trustUsage, setTrustUsage } = f
  const descriptor = account.descriptor
  const showRoutes = isStaticKeyProvider(channel.provider, descriptor)
  const [injectValid, setInjectValid] = useState(true)
  const [headersValid, setHeadersValid] = useState(true)
  const [rulesValid, setRulesValid] = useState(true)
  const [mappingValid, setMappingValid] = useState(true)
  const [routesValid, setRoutesValid] = useState(true)
  const issue: BehaviorIssue | null = !injectValid ? 'inject'
    : !headersValid ? 'headers'
    : !rulesValid || !mappingValid || !behaviorSettingsValid(settings) ? 'codes'
    : showRoutes && !routesValid ? 'routes'
    : null
  useLayoutEffect(() => {
    if (!clientsOnly) onIssueChange(issue)
  }, [clientsOnly, onIssueChange, issue])
  const behaviorCustom = settings.thinking_to_content || settings.bill_by_response_model
    || trustUsage !== f.oauth
    || (settings.tool_loss_policy ?? 'safe') !== 'safe'
    || settings.responses_native !== undefined && settings.responses_native !== defaultResponsesNative(form.provider, descriptor)
    || settings.strip_request_fields.length > 0 || Object.keys(settings.inject_request_fields ?? {}).length > 0
    || Object.keys(settings.extra_headers ?? {}).length > 0
    || (settings.request_overrides?.length ?? 0) > 0
    || Object.keys(settings.status_code_mapping ?? {}).length > 0
    || (settings.advanced_routes?.length ?? 0) > 0
  return (
    <>
      <AllowedClientsEditor settings={settings} onChange={setSettings} defaultOpen={clientsOpen} />
      {!clientsOnly && <>
      {supportsExtension(channel.provider, 'claude_code', descriptor) && (
        <ClientProfileEditor settings={settings} onChange={setSettings} />
      )}
      {supportsExtension(channel.provider, 'codex_client', descriptor) && (
        <CodexClientEditor settings={settings} onChange={setSettings} />
      )}
      <OptionalSection id="channel-behavior-options" title={t('admin:channelBehaviorOptions')} defaultOpen
        summary={t(behaviorCustom ? 'admin:channelOptionsCustomized' : 'admin:channelOptionsDefault')}>
        <div className="-my-2 flex flex-col divide-y divide-border/70 [&>label]:min-h-11 [&>label]:gap-3 [&>label]:py-2.5 [&>label]:text-pretty">
          <Switch
            label={t('admin:thinkingToContent')}
            description={t('admin:thinkingToContentHint')}
            checked={settings.thinking_to_content}
            onChange={(v) => setSettings((s) => ({ ...s, thinking_to_content: v }))}
          />
          <Switch
            label={t('admin:billByResponseModel')}
            description={t('admin:billByResponseModelHint')}
            checked={settings.bill_by_response_model}
            onChange={(v) => setSettings((s) => ({ ...s, bill_by_response_model: v }))}
          />
          <Switch
            label={t('admin:trustUpstreamUsage')}
            description={t(f.oauth ? 'admin:trustUpstreamUsageSubscriptionHint' : 'admin:trustUpstreamUsageHint')}
            checked={trustUsage}
            onChange={setTrustUsage}
          />
          {speaksOpenAi(channel.provider, descriptor) && (
            <Switch
              label={t('admin:responsesNative')}
              description={t('admin:responsesNativeHint')}
              checked={settings.responses_native ?? defaultResponsesNative(channel.provider, descriptor)}
              onChange={(v) => setSettings((s) => ({ ...s, responses_native: v }))}
            />
          )}
        </div>
        <div className="flex flex-col gap-4 border-t border-border/70 pt-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="d-tool-loss" className="text-[13px] text-foreground">{t('admin:toolLossPolicy')}</Label>
          <Select
            id="d-tool-loss"
            className="w-full max-w-md max-md:[&>select]:h-11"
            aria-describedby="d-tool-loss-hint"
            value={settings.tool_loss_policy ?? 'safe'}
            onChange={(v) => setSettings((s) => ({ ...s, tool_loss_policy: TOOL_LOSS_POLICIES.find((p) => p === v) ?? 'safe' }))}
            options={TOOL_LOSS_POLICIES.map((p) => ({ value: p, label: t(`admin:toolLoss_${p}`) }))}
          />
          <p id="d-tool-loss-hint" className="text-xs leading-5 text-pretty text-muted-foreground" aria-live="polite">
            {t(`admin:toolLoss_${settings.tool_loss_policy ?? 'safe'}_hint`)}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="d-strip" className="text-[13px] text-foreground">{t('admin:stripFields')}</Label>
          <p className="text-xs leading-5 text-muted-foreground">{t('admin:stripFieldsHint')}</p>
          <TagInput
            id="d-strip"
            value={settings.strip_request_fields}
            onChange={(v) => setSettings((s) => ({ ...s, strip_request_fields: v }))}
            placeholder="logit_bias"
          />
        </div>
        <InjectFieldsEditor
          value={settings.inject_request_fields ?? {}}
          onValidChange={setInjectValid}
          onChange={(inject_request_fields) =>
            setSettings((s) => {
              if (Object.keys(inject_request_fields).length) return { ...s, inject_request_fields }
              const { inject_request_fields: _drop, ...rest } = s
              return rest
            })
          }
        />
        <ExtraHeadersEditor
          value={settings.extra_headers ?? {}}
          onValidChange={setHeadersValid}
          onChange={(extra_headers) =>
            setSettings((s) => {
              if (Object.keys(extra_headers).length) return { ...s, extra_headers }
              const { extra_headers: _drop, ...rest } = s
              return rest
            })
          }
        />
        <RequestOverridesEditor
          value={settings.request_overrides ?? []}
          onValidChange={setRulesValid}
          onChange={(request_overrides) =>
            setSettings((settings) => {
              if (request_overrides.length) return { ...settings, request_overrides }
              const { request_overrides: _drop, ...rest } = settings
              return rest
            })
          }
        />
        <StatusCodeMappingEditor
          value={settings.status_code_mapping ?? {}}
          onValidChange={setMappingValid}
          onChange={(status_code_mapping) =>
            setSettings((settings) => {
              if (Object.keys(status_code_mapping).length) return { ...settings, status_code_mapping }
              const { status_code_mapping: _drop, ...rest } = settings
              return rest
            })
          }
        />
        {showRoutes && (
          <AdvancedRoutesEditor
            value={settings.advanced_routes ?? []}
            onValidChange={setRoutesValid}
            onChange={(advanced_routes) =>
              setSettings((s) => {
                if (advanced_routes.length) return { ...s, advanced_routes }
                const { advanced_routes: _drop, ...rest } = s
                return rest
              })
            }
          />
        )}
        </div>
      </OptionalSection>
      <ChannelBehaviorDryRun
        provider={channel.provider}
        apiBase={form.api_base}
        models={f.models}
        modelMapping={f.modelMapping}
        settings={settings}
        behaviorValid={modelMappingValid && issue === null}
      />
      </>}
    </>
  )
}
