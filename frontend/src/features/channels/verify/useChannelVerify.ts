import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/components/ui/toast'
import {
  type ChallengeSampleSummary,
  type FingerprintReport,
  type ProtocolCheckResult,
  type TokenizerPosterior,
  type TokenizerReport,
  type TokenizerVerdict,
  type VerifyCheckSelection,
  type VerifyEvent,
  type VerifyReport,
  fetchVerifyBank,
  refreshVerifyBank,
  streamChannelVerify,
} from '@/features/channels/channel-verify-api'
import type { ChannelRow } from '@/features/channels/types'
import { ApiError, getKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'

export type VerifyPhase = 'idle' | 'running' | 'done' | 'failed'

export interface TokenizerLiveState {
  probesRun: number
  maxProbes: number
  posterior: TokenizerPosterior
  verdict: TokenizerVerdict | null
}

export interface StageError {
  stage: string
  message: string
}

/// 渠道验真状态机与 SSE 流控钩子：负责参考库查询/刷新、验真选项、SSE 事件归约与取消清理。
export function useChannelVerify(channel: ChannelRow) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()

  const [model, setModel] = useState(channel.models[0] ?? '')
  const [keyId, setKeyId] = useState('')
  const [checks, setChecks] = useState<VerifyCheckSelection>({
    protocol: true,
    tokenizer: true,
    fingerprint: true,
  })
  const [phase, setPhase] = useState<VerifyPhase>('idle')
  const [stageNote, setStageNote] = useState<string | null>(null)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [stageErrors, setStageErrors] = useState<StageError[]>([])
  const [upstreamModel, setUpstreamModel] = useState<string | null>(null)
  const [mimicActive, setMimicActive] = useState(false)
  const [protocol, setProtocol] = useState<ProtocolCheckResult | null>(null)
  const [tokenizerLive, setTokenizerLive] = useState<TokenizerLiveState | null>(null)
  const [tokenizer, setTokenizer] = useState<TokenizerReport | null>(null)
  const [samples, setSamples] = useState<ChallengeSampleSummary[]>([])
  const [fingerprint, setFingerprint] = useState<FingerprintReport | null>(null)
  const [report, setReport] = useState<VerifyReport | null>(null)

  const stopRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopRef.current?.(), [])

  const bank = useQuery({
    queryKey: qk.verifyBank,
    queryFn: fetchVerifyBank,
    staleTime: 60_000,
  })

  const refreshBank = useMutation({
    mutationFn: refreshVerifyBank,
    onSuccess: (next) => {
      queryClient.setQueryData(qk.verifyBank, next)
      toast.success(t('admin:channelVerifyBankRefreshed'))
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const anyCheckSelected = checks.protocol || checks.tokenizer || checks.fingerprint

  const handleEvent = (ev: VerifyEvent) => {
    switch (ev.type) {
      case 'init':
        setUpstreamModel(ev.upstream_model)
        setMimicActive(ev.mimic_profile_active)
        queryClient.setQueryData(qk.verifyBank, ev.bank)
        break
      case 'stage': {
        const label = t(`admin:channelVerifyStage_${ev.stage}`, { defaultValue: ev.stage })
        if (ev.completed !== null && ev.completed !== undefined && ev.total) {
          setStageNote(`${label} (${ev.completed}/${ev.total})`)
        } else if (ev.status === 'loading_bank') {
          setStageNote(t('admin:channelVerifyLoadingBank'))
        } else {
          setStageNote(label)
        }
        break
      }
      case 'protocol_result':
        setProtocol(ev.result)
        break
      case 'tokenizer_progress':
        setTokenizerLive({
          probesRun: ev.probes_run,
          maxProbes: ev.max_probes,
          posterior: ev.posterior,
          verdict: ev.verdict ?? null,
        })
        setStageNote(`${t('admin:channelVerifyStage_tokenizer')} (${ev.probes_run}/${ev.max_probes})`)
        break
      case 'tokenizer_result':
        setTokenizer(ev.result)
        setTokenizerLive(null)
        break
      case 'fingerprint_sample':
        setSamples((prev) => {
          const next = [...prev.filter((s) => s.index !== ev.sample.index), ev.sample]
          return next.sort((a, b) => a.index - b.index)
        })
        break
      case 'fingerprint_result':
        setFingerprint(ev.result)
        setSamples(ev.result.samples)
        void queryClient.invalidateQueries({ queryKey: qk.verifyBank })
        break
      case 'error':
        setStageErrors((prev) => [...prev, { stage: ev.stage, message: ev.message }])
        break
      case 'done':
        setReport(ev.report)
        setPhase('done')
        setStageNote(null)
        break
    }
  }

  const start = () => {
    const key = getKey()
    if (key === null || model === '' || !anyCheckSelected) return
    stopRef.current?.()
    setPhase('running')
    setStageNote(t('admin:channelVerifyStarting'))
    setStreamError(null)
    setStageErrors([])
    setUpstreamModel(null)
    setMimicActive(false)
    setProtocol(null)
    setTokenizerLive(null)
    setTokenizer(null)
    setSamples([])
    setFingerprint(null)
    setReport(null)

    stopRef.current = streamChannelVerify(
      channel.id,
      {
        model,
        checks,
        ...(keyId !== '' ? { key_id: Number(keyId) } : {}),
      },
      key,
      {
        onEvent: handleEvent,
        onEnd: () => {
          setPhase((curr) => (curr === 'running' ? 'done' : curr))
          setStageNote(null)
        },
        onError: (code, status, param, message) => {
          setStreamError(
            [describeError(new ApiError(status, code, param)), message].filter(Boolean).join(' · '),
          )
          setPhase('failed')
          setStageNote(null)
        },
      },
    )
  }

  const cancel = () => {
    stopRef.current?.()
    stopRef.current = null
    setPhase((curr) => (curr === 'running' ? (report ? 'done' : 'idle') : curr))
    setStageNote(null)
  }

  return {
    model,
    setModel,
    keyId,
    setKeyId,
    checks,
    setChecks,
    anyCheckSelected,
    phase,
    stageNote,
    streamError,
    stageErrors,
    upstreamModel,
    mimicActive,
    protocol,
    tokenizerLive,
    tokenizer,
    activePosterior: tokenizer?.posterior ?? tokenizerLive?.posterior ?? null,
    samples,
    fingerprint,
    report,
    bank,
    refreshBank,
    start,
    cancel,
  }
}
