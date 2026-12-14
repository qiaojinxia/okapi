import { useState } from 'react'
import type { ChannelRow, ChannelSettings } from '@/features/channels/types'
import { draftOf, toBinding } from '@/features/proxies/EgressPicker'
import type { EgressDraft } from '@/features/proxies/EgressPicker'
import { parseLimit } from '../account-controls/policy'
import { useAccountCapabilities } from '../account-controls/api'
import { costMilliToRatio, ratioToCostMilli, readSettings } from '@/features/channels/types'
import { defaultMembership } from '@/features/channels/PoolMembership'
import type { PoolMember } from '@/features/pools/types'
import { parseInt32 } from '@/lib/int32'
import { usePermission } from '@/hooks/use-auth'
import { oauthImportProblem, sessionKeyProblem } from './oauth-import'

export type OAuthInputMode = 'login' | 'cookie' | 'import'
export type SessionAuthMode = 'oauth' | 'setup_token'

/// 渠道抽屉的表单状态与由它算出的校验结果：新建与编辑共用一份，四个分区组件各取所需。
/// 新建态可选传入 `template`（从已有渠道作为模板预填协议/地址/模型/调度/设置/池/出口，名称与凭证保持空白）。
export function useChannelForm(channel: ChannelRow | undefined, template?: ChannelRow) {
  const isEdit = channel !== undefined
  const seed = channel ?? template
  // 入池只有全站范围的 channel.write 能做（后端 pools_require_all_scope）；own 范围建出来是孤儿，等管理员审过再入池
  const canManagePools = usePermission()('channel.write')
  const [form, setForm] = useState({
    name: channel?.name ?? '',
    provider: seed?.provider ?? 'openai',
    api_base: seed?.api_base ?? '',
    priority: String(seed?.priority ?? 0),
    cost: costMilliToRatio(seed?.cost_milli ?? 1000),
  })
  const account = useAccountCapabilities(form.provider)
  const authorization = account.capabilities?.authorization
  const sessionAuth = account.capabilities?.session_auth
  const accountReady = account.isSuccess
  const costMilli = ratioToCostMilli(form.cost)
  const [models, setModels] = useState<string[]>(seed?.models ?? [])
  const [modelMapping, setModelMappingState] = useState<Record<string, string>>(
    () => ({ ...seed?.model_mapping }),
  )
  const [modelMappingDirty, setModelMappingDirty] = useState(false)
  const setModelMapping = (next: Record<string, string>) => {
    setModelMappingState(next)
    setModelMappingDirty(true)
  }
  const [credential, setCredential] = useState('')
  const [oauthInput, setOauthInput] = useState<OAuthInputMode>(
    channel?.keys.some((key) => key.oauth_refreshable === false)
      ? 'import' : 'login',
  )
  const [sessionAuthMode, setSessionAuthMode] = useState<SessionAuthMode>('oauth')
  const [rotationKeyId, setRotationKeyId] = useState<number | undefined>(
    channel?.keys.length === 1 ? channel.keys[0]?.id : undefined,
  )
  const [settings, setSettings] = useState<ChannelSettings>(readSettings(seed?.settings ?? null))
  // 只在编辑时可改；新建不传，由后端按协议给缺省值（订阅号信任，API key 渠道复核）
  const [trustUsage, setTrustUsage] = useState(channel?.trust_upstream_usage ?? false)
  const [controlValid, setControlValid] = useState(true)
  const [newConcurrency, setNewConcurrency] = useState('')
  const concurrency = parseLimit(newConcurrency)
  const concurrencyValid = concurrency !== null && (concurrency === undefined || concurrency <= 2_147_483_647)
  // 留空按 0；写错（含越界）就拦下提交，不再悄悄按 0 存
  const priority = parseInt32(form.priority)
  // 新建时的池成员关系：缺省只进 default 池（建完即对 default 分组可用）；
  // 渠道只服务它所在的池，全站分组都配了专属池的站点在这里勾对应的池
  const [newPools, setNewPools] = useState<PoolMember[]>(() =>
    template?.pool_members && template.pool_members.length > 0
      ? template.pool_members.map((m) => ({ ...m }))
      : defaultMembership(),
  )
  // 新建时的出口（§11.41）：缺省继承全局默认；OAuth 登录在换码前就按它选代理
  const [newEgress, setNewEgress] = useState<EgressDraft>(() => draftOf(template?.egress))
  const egressBinding = toBinding(newEgress)

  // Login uses browser exchange; cookie auth uses sessionKey auto-auth; imported Claude tokens use the ordinary channel create endpoint.
  const oauth = Boolean(authorization || sessionAuth)
  const cookieAuth = Boolean(sessionAuth) && (!authorization || oauthInput === 'cookie')
  const importToken = Boolean(authorization?.access_token_prefix) && oauthInput === 'import'
  // 贴错了格式（refresh token、API Key、残缺 JSON……）就地说明并拦下提交
  const importProblem = importToken
    ? oauthImportProblem(credential, authorization?.access_token_prefix ?? '', sessionAuth?.session_key_prefix)
    : null
  const cookieProblem = cookieAuth ? sessionKeyProblem(credential, sessionAuth?.session_key_prefix) : null
  // 缺省地址以后端协议注册表为准（/admin/channels/providers 的 default_base）。注册表明说没有缺省地址的协议才必填；
  // 目录还没到、或不认识这个协议时前端不判必填——新建本来就要等目录就绪，保存时后端照样校验
  const defaultBase = account.descriptor?.default_base ?? undefined
  const endpointRequired = account.descriptor !== undefined && !account.descriptor.default_base
  const endpointValid = !endpointRequired || form.api_base.trim() !== ''
  // 拉上游模型：已保存的渠道走渠道自己的凭证；新建时用表单里刚填的（订阅账号要先登录，没有草稿凭证可用）
  const canDiscover = isEdit || (accountReady && !oauth && endpointValid && credential.trim() !== '' && egressBinding !== null)
  const [unknownModels, setUnknownModels] = useState<string[]>([])
  return {
    isEdit,
    canManagePools,
    form,
    setForm,
    account,
    authorization,
    sessionAuth,
    accountReady,
    costMilli,
    models,
    setModels,
    modelMapping,
    setModelMapping,
    modelMappingDirty,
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
    trustUsage,
    setTrustUsage,
    controlValid,
    setControlValid,
    newConcurrency,
    setNewConcurrency,
    concurrency,
    concurrencyValid,
    priority,
    newPools,
    setNewPools,
    newEgress,
    setNewEgress,
    egressBinding,
    oauth,
    cookieAuth,
    importToken,
    importProblem,
    cookieProblem,
    defaultBase,
    endpointRequired,
    endpointValid,
    canDiscover,
    unknownModels,
    setUnknownModels,
  }
}

export type ChannelForm = ReturnType<typeof useChannelForm>
