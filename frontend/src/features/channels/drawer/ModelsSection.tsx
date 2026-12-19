import { ModelTagsInput } from '@/features/models/model-input'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { ModelPicker } from '@/features/channels/ModelPicker'
import { isCloudManaged } from '@/features/channels/types'
import { PoolMembership, PoolMembershipEditor, type PoolDraft } from '@/features/channels/PoolMembership'
import type { ChannelForm } from './use-channel-form'
import { ModelMappingEditor } from './ModelMappingEditor'
import { providerFormSpec } from './provider-form-spec'

interface ModelsSectionProps {
  only?: 'models' | 'pools'
  f: ChannelForm
  channel: ChannelRow | undefined
  poolsOpen?: boolean
  discover: { isPending: boolean; mutate: () => void }
  onDone: () => void
  onPoolsChange?: (draft: PoolDraft) => void
  onMappingValidChange?: (valid: boolean) => void
}

/// 「模型与渠道池」：服务的模型（手填 / 从上游拉取）、模型映射与池成员关系。
export function ModelsSection({ f, channel, poolsOpen, discover, onDone, onPoolsChange, onMappingValidChange, only }: ModelsSectionProps) {
  const { t } = useTranslation()
  const isEdit = channel !== undefined
  const { canManagePools, form, account, models, setModels, modelMapping, setModelMapping, newPools, setNewPools, oauth, canDiscover, unknownModels } = f
  const modelsHintKey = providerFormSpec(form.provider).modelsHintKey
  return (
    <>
      {only !== 'pools' && <FieldGroup
        title={t('admin:groupModels')}
        className={isEdit && !only ? '[&_[data-slot=field-group-title]]:sr-only' : undefined}
        hint={
          modelsHintKey
            ? t(modelsHintKey)
            : isCloudManaged(form.provider, account.descriptor)
              ? t('admin:cloudModelsHint')
              : oauth
                ? t('admin:oauthModelsHint')
                : isEdit && !only ? undefined : t('admin:groupModelsHint')
        }
      >
        <ModelPicker value={models} onChange={setModels} compact={isEdit} />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="d-models">{t('admin:modelsManual')}</Label>
          <ModelTagsInput
            id="d-models"
            value={models}
            onChange={setModels}
            placeholder={t('admin:tagInputHint')}
          />
        </div>
        {(isEdit || !oauth) && (
          // 新建时凭证在引导的上一步已经填好，这里总能拉
          <Button size="sm" variant="outline" className="self-start max-md:min-h-11" disabled={!canDiscover || discover.isPending}
            onClick={() => discover.mutate()}>
            {t('admin:fetchModels')}
          </Button>
        )}
        {!isEdit && oauth && <p className="text-xs text-muted-foreground">{t('admin:fetchModelsAfterLogin')}</p>}
        {unknownModels.length > 0 && (
          <p role="status" data-testid="discovered-unpriced" className="rounded-lg bg-muted/60 p-3 text-xs leading-5 text-muted-foreground">
            {t('admin:discoveredUnknown', { n: unknownModels.length, first: unknownModels.slice(0, 3).join(', ') })}{' '}
            <a href="/admin/pricing" target="_blank" rel="noopener noreferrer" className="rounded-sm text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('admin:discoveredUnknownGo')}</a>
          </p>
        )}
      </FieldGroup>}
      {isEdit && !only && (
        <ModelMappingEditor value={modelMapping} onChange={setModelMapping} onValidChange={onMappingValidChange} />
      )}
      {isEdit && canManagePools && only !== 'models' && (
        <PoolMembership
          channelId={channel.id}
          current={channel.pool_members ?? []}
          defaultOpen={poolsOpen}
          onDone={onDone}
          onPoolsChange={onPoolsChange}
        />
      )}
      {!canManagePools && (
        <p role="note" className="text-xs text-muted-foreground">{t('admin:poolsAdminOnly')}</p>
      )}

      {!isEdit && canManagePools && (
        <OptionalSection id="channel-pools" title={t('admin:poolMembership')} hint={t('admin:poolMembershipHint')}
          summary={newPools.map((member) => member.pool_code + (member.priority_override !== null || member.weight_override !== null
            ? ` (${t('admin:channelOptionsCustomized')})` : '')).join(', ') || t('admin:channelPoolsEmpty')}
          error={newPools.length === 0 ? t('admin:poolOrphanWarning') : undefined}>
          <PoolMembershipEditor value={newPools} onChange={setNewPools} />
        </OptionalSection>
      )}
    </>
  )
}
