import { useMutation } from '@tanstack/react-query'
import { ClipboardPaste, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { WorkspacePanel } from '@/components/ui/workspace-panel'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { Label } from '@/components/ui/input'
import { Tabs } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { RatioSyncPanel } from '@/features/models/RatioSyncPanel'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'

type ImportTab = 'paste' | 'sync'

/// 价格导入两条路：粘贴 new-api 导出的 JSON（全量覆盖），或在线拉取若干源逐项对比后择项应用
/// （IMPLEMENTATION §11.36）。粘贴页保留原始 JSON 输入是刻意的：粘贴的是**别处导出的产物**，
/// 用户不需要理解其结构，只要整段复制过来即可。
export function ImportDrawer({ active, onDirtyChange, onBusyChange, onClose, onDone, blocked }: {
  onBusyChange: (busy: boolean) => void
  blocked: boolean
  active: boolean
  onDirtyChange: (dirty: boolean) => void
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [tab, setTab] = useState<ImportTab>('paste')
  const [json, setJson] = useState('')
  const [syncDirty, setSyncDirty] = useState(false)
  const [appliedJson, setAppliedJson] = useState('')
  const dirty = json !== appliedJson || syncDirty
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const cancel = () => {
    if (!dirty) return onClose()
    confirm({ title: t('common:unsavedLeaveTitle'), description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'), onConfirm: onClose })
  }

  const run = useMutation({
    mutationFn: (text: string) => {
      const parsed: unknown = JSON.parse(text)
      return apiFetch<{ imported: number; skipped: string[] }>('/admin/pricing/import-newapi', {
        method: 'POST',
        body: parsed,
      })
    },
    onSuccess: (r, submitted) => {
      toast.success(t('admin:importResult', { imported: r.imported, skipped: r.skipped.length }))
      setAppliedJson(submitted)
      onDone()
    },
    onError: (err) =>
      toast.error(err instanceof SyntaxError ? t('admin:advancedBadJson') : describeError(err)),
  })

  const [applying, setApplying] = useState(false)
  const busy = applying || run.isPending
  useEffect(() => onBusyChange(busy), [busy, onBusyChange])
  return (
    <WorkspacePanel id="pricing-import" labelledBy="pricing-tabs-import" dataSlot="pricing-import-workspace"
      active={active} title={t('admin:importTitle')} onEscape={busy ? undefined : cancel}
      description={tab === 'paste' ? t('admin:importDesc') : t('admin:syncTitle')}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={cancel}>
            {t('common:cancel')}
          </Button>
          {tab === 'paste' && (
            <Button disabled={blocked || json.trim() === '' || busy} loading={run.isPending} onClick={() => run.mutate(json)}>
              {t('admin:importRun')}
            </Button>
          )}
        </>
      }
    >
      {dialog}
      {blocked && <p role="status" className="mb-4 rounded-lg bg-warning-soft px-3 py-2 text-sm text-warning-ink">{t('admin:workspacePriceConflict')}</p>}
      <Tabs
        id="pricing-methods"
        items={[
          { id: 'paste', panelId: 'pricing-paste', label: t('admin:importTabPaste'), icon: ClipboardPaste, dirty: json !== appliedJson },
          { id: 'sync', panelId: 'pricing-sync', label: t('admin:importTabSync'), icon: RefreshCw, dirty: syncDirty },
        ]}
        active={tab}
        onChange={(id) => { if (!busy) setTab(id as ImportTab) }}
        className="mb-4"
      />
      <div id="pricing-paste" role="tabpanel" aria-labelledby="pricing-methods-paste" hidden={tab !== 'paste'}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="import">{t('admin:importPaste')}</Label>
          <Textarea
            id="import"
            rows={16}
            readOnly={run.isPending}
            className="font-mono text-base md:text-xs"
            value={json}
            placeholder={t('admin:importPlaceholder')}
            onChange={(e) => setJson(e.target.value)}
          />
        </div>
      </div>
      <div id="pricing-sync" role="tabpanel" aria-labelledby="pricing-methods-sync" hidden={tab !== 'sync'} inert={applying}>
        <RatioSyncPanel blocked={blocked || run.isPending} onBusyChange={setApplying} onApplied={onDone} onDirtyChange={setSyncDirty} />
      </div>
    </WorkspacePanel>
  )
}
