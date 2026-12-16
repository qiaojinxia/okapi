import {
  CheckCircle2,
  ChevronRight,
  Circle,
  Code2,
  Download,
  Eye,
  FileCode2,
  FilePlus2,
  FolderOpen,
  Image as ImageIcon,
  ListTodo,
  Loader2,
  Pencil,
  RefreshCw,
  Server,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  downloadImageAsset,
  formatBytes,
  getImageAsset,
  isImageExtension,
  resolveImageSrc,
} from './agent-images'
import type { McpCatalog } from './agent-mcp'
import {
  ALL_AGENT_TOOL_GROUPS,
  normalizeWorkspacePath,
  type AgentPlanStep,
  type AgentToolGroupId,
  type WorkspaceFile,
} from './agent-tools'
import { downloadText } from './export'
import { Markdown } from './markdown'
import type { AgentExecutionPolicy } from './settings'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { formatCount, formatMoneyAggregate } from '@/lib/money'
import { cn } from '@/lib/utils'

export type WorkspaceTab = 'plan' | 'files' | 'tools'

export interface SessionTelemetry {
  steps: number
  toolCallsOk: number
  toolCallsErr: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  totalCostMicro: number | null
}

const TOOL_GROUP_NAMES: Record<AgentToolGroupId, string> = {
  workspace: 'list_files, read_file, write_file, edit_file, delete_file, search_files',
  plan: 'update_plan',
  math: 'calculate',
  data: 'json_query',
  clock: 'get_current_time',
  catalog: 'lookup_models',
  image: 'generate_image, edit_image',
}

function fileExtension(path: string): string {
  const dot = path.lastIndexOf('.')
  return dot >= 0 ? path.slice(dot + 1).toLowerCase() : ''
}

function canPreviewExt(ext: string): boolean {
  return (
    ext === 'md' ||
    ext === 'markdown' ||
    ext === 'html' ||
    ext === 'htm' ||
    ext === 'svg' ||
    ext === 'json' ||
    ext === 'csv' ||
    isImageExtension(ext)
  )
}

/// 剥离 SVG 中的脚本与事件属性，再以 data URI `<img>` 渲染，完全兼容 `script-src 'self'` CSP。
function sanitizeSvg(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
}

function parseCsvRows(raw: string): string[][] {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(0, 100)
    .map((line) => {
      const cells: string[] = []
      let cur = ''
      let inQuotes = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (inQuotes) {
          if (ch === '"' && line[i + 1] === '"') {
            cur += '"'
            i++
          } else if (ch === '"') {
            inQuotes = false
          } else {
            cur += ch
          }
        } else if (ch === '"') {
          inQuotes = true
        } else if (ch === ',') {
          cells.push(cur.trim())
          cur = ''
        } else {
          cur += ch
        }
      }
      cells.push(cur.trim())
      return cells
    })
}

function FilePreview({ file }: { file: WorkspaceFile }) {
  const { t } = useTranslation()
  const ext = fileExtension(file.path)
  if (file.kind === 'image' || isImageExtension(ext)) {
    const src = resolveImageSrc(file)
    const asset = getImageAsset(file.imageAssetId)
    const sizeLabel = formatBytes(file.sizeBytes ?? asset?.sizeBytes)
    const revisedPrompt = asset?.revisedPrompt
    return (
      <div className="flex flex-col gap-2">
        {src ? (
          <div className="flex min-h-40 items-center justify-center overflow-auto rounded-lg border border-border/70 bg-muted/25 p-2">
            <img
              src={src}
              alt={revisedPrompt || file.path}
              className="max-h-80 max-w-full rounded object-contain"
            />
          </div>
        ) : (
          <div className="flex min-h-32 items-center justify-center rounded-lg border border-dashed border-border bg-muted/20 p-4 text-center text-xs text-muted-foreground">
            {t('portal:agentImageExpired')}
          </div>
        )}
        {(file.mimeType || sizeLabel || revisedPrompt) && (
          <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            {(file.mimeType || sizeLabel) && (
              <div className="flex flex-wrap items-center gap-2 font-mono">
                {file.mimeType && <span>{file.mimeType}</span>}
                {sizeLabel && <span>{sizeLabel}</span>}
              </div>
            )}
            {revisedPrompt && <p className="leading-4">{revisedPrompt}</p>}
          </div>
        )}
      </div>
    )
  }
  if (ext === 'md' || ext === 'markdown') {
    return (
      <div className="rounded-lg border border-border/70 bg-background/70 p-3 text-sm leading-6">
        <Markdown source={file.content} />
      </div>
    )
  }
  if (ext === 'svg') {
    const safe = sanitizeSvg(file.content)
    return (
      <div className="flex min-h-40 items-center justify-center overflow-auto rounded-lg border border-border/70 bg-background p-3">
        <img
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(safe)}`}
          alt={file.path}
          className="max-h-80 max-w-full object-contain"
        />
      </div>
    )
  }
  if (ext === 'html' || ext === 'htm') {
    // 严格空 sandbox=""：仅渲染静态 HTML+CSS 预览，禁止脚本与同源访问，兼容 CSP 且零 XSS 面
    return (
      <iframe
        sandbox=""
        title={file.path}
        srcDoc={file.content}
        className="h-80 w-full rounded-lg border border-border/70 bg-card"
      />
    )
  }
  if (ext === 'csv') {
    const rows = parseCsvRows(file.content)
    const head = rows[0] ?? []
    const body = rows.slice(1)
    return (
      <div className="max-h-80 overflow-auto rounded-lg border border-border/70 bg-background">
        <table className="w-full border-collapse text-left text-xs">
          {head.length > 0 && (
            <thead className="bg-muted/60 text-muted-foreground">
              <tr>
                {head.map((cell, idx) => (
                  <th key={idx} className="border-b border-border px-2.5 py-1.5 font-medium">
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody className="divide-y divide-border/60">
            {body.map((row, rIdx) => (
              <tr key={rIdx}>
                {row.map((cell, cIdx) => (
                  <td key={cIdx} className="px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }
  if (ext === 'json') {
    let pretty = file.content
    try {
      pretty = JSON.stringify(JSON.parse(file.content), null, 2)
    } catch {
      // 保留原文
    }
    return (
      <pre className="max-h-80 overflow-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-xs leading-5 text-foreground">
        {pretty}
      </pre>
    )
  }
  return null
}

/// Agent 工作区面板（桌面端分栏展示、窄屏抽屉展示）：
/// 集成实时计划清单（Plan）、虚拟工作区文件与 Artifact 预览（Files）、内置工具与会话统计（Tools & Trace）。
export function AgentWorkspacePanel({
  tab,
  onTabChange,
  plan,
  files,
  selectedFile,
  onSelectFile,
  onUpsertFile,
  onDeleteFile,
  onUploadFiles,
  enabledGroups,
  onToggleGroup,
  imageModels,
  defaultImageModel,
  onDefaultImageModelChange,
  confirmImageCalls,
  onConfirmImageCallsChange,
  mcpEnabled,
  onToggleMcp,
  mcpCatalog,
  mcpLoading,
  mcpError,
  onRefreshMcp,
  policy,
  onPolicyChange,
  maxSteps,
  onMaxStepsChange,
  telemetry,
  locale,
  onClose,
}: {
  tab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  plan: AgentPlanStep[]
  files: Record<string, WorkspaceFile>
  selectedFile: string | null
  onSelectFile: (path: string | null) => void
  onUpsertFile: (path: string, content: string) => void
  onDeleteFile: (path: string) => void
  onUploadFiles: (list: FileList | null) => Promise<void>
  enabledGroups: AgentToolGroupId[]
  onToggleGroup: (group: AgentToolGroupId) => void
  imageModels: string[]
  defaultImageModel: string
  onDefaultImageModelChange: (model: string) => void
  confirmImageCalls: boolean
  onConfirmImageCallsChange: (value: boolean) => void
  mcpEnabled: boolean
  onToggleMcp: () => void
  mcpCatalog: McpCatalog | null
  mcpLoading: boolean
  mcpError: boolean
  onRefreshMcp: () => void
  policy: AgentExecutionPolicy
  onPolicyChange: (policy: AgentExecutionPolicy) => void
  maxSteps: number
  onMaxStepsChange: (n: number) => void
  telemetry: SessionTelemetry
  locale: string
  onClose?: () => void
}) {
  const { t } = useTranslation()
  const imageModelListId = useId()
  const fileList = Object.values(files).sort((a, b) => a.path.localeCompare(b.path))
  const activeFile = (selectedFile && files[selectedFile]) || fileList[0] || null
  const activeExt = activeFile ? fileExtension(activeFile.path) : ''
  const isActiveImage = activeFile !== null && (activeFile.kind === 'image' || isImageExtension(activeExt))
  const previewable = activeFile !== null && (isActiveImage || canPreviewExt(activeExt))

  const [viewMode, setViewMode] = useState<'preview' | 'code' | 'edit'>('preview')
  const [creatingFile, setCreatingFile] = useState(false)
  const [newPath, setNewPath] = useState('')
  const uploadRef = useRef<HTMLInputElement>(null)

  const effectiveView = isActiveImage ? 'preview' : viewMode === 'preview' && !previewable ? 'code' : viewMode
  const planDone = plan.filter((s) => s.status === 'done').length

  const handleCreateFile = () => {
    const normalized = normalizeWorkspacePath(newPath)
    if (!normalized) {
      toast.error(t('portal:agentFileInvalidPath'))
      return
    }
    if (!(normalized in files)) {
      onUpsertFile(normalized, '')
    }
    onSelectFile(normalized)
    setNewPath('')
    setCreatingFile(false)
    setViewMode('edit')
  }

  const mcpCount = mcpCatalog?.tools.length ?? 0
  const tabs: Array<{ id: WorkspaceTab; label: string; icon: typeof ListTodo; count?: number }> = [
    { id: 'plan', label: t('portal:agentTabPlan'), icon: ListTodo, count: plan.length || undefined },
    { id: 'files', label: t('portal:agentTabFiles'), icon: FolderOpen, count: fileList.length || undefined },
    {
      id: 'tools',
      label: t('portal:agentTabTools'),
      icon: Wrench,
      count: enabledGroups.length + (mcpEnabled && mcpCount > 0 ? 1 : 0),
    },
  ]

  return (
    <aside
      data-slot="agent-workspace-panel"
      aria-label={t('portal:agentWorkspaceTitle')}
      className="flex h-full min-h-0 flex-col bg-card"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div role="tablist" aria-label={t('portal:agentWorkspaceTitle')} className="flex min-w-0 items-center gap-1">
          {tabs.map((item) => {
            const Icon = item.icon
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-workspace-tab={item.id}
                onClick={() => onTabChange(item.id)}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
                  active
                    ? 'bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span>{item.label}</span>
                {item.count !== undefined && (
                  <span className="rounded-full bg-background/80 px-1.5 font-mono text-[10px] tabular-nums">
                    {item.count}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        {onClose && (
          <IconButton icon={X} label={t('common:close')} onClick={onClose} className="h-7 w-7" />
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
        {tab === 'plan' && (
          <div data-slot="agent-plan-panel" className="flex flex-col gap-3">
            {plan.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4 text-center text-xs leading-5 text-muted-foreground">
                {t('portal:agentPlanEmpty')}
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-foreground">{t('portal:agentPlanProgress')}</span>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {planDone} / {plan.length}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300"
                    style={{ width: `${Math.round((planDone / plan.length) * 100)}%` }}
                  />
                </div>
                <ol className="flex flex-col gap-1.5">
                  {plan.map((step, idx) => (
                    <li
                      key={`${idx}-${step.title}`}
                      data-plan-status={step.status}
                      className="flex items-start gap-2 rounded-lg border border-border/70 bg-background/60 px-2.5 py-2 text-xs"
                    >
                      {step.status === 'done' ? (
                        <CheckCircle2 aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success-ink" />
                      ) : step.status === 'in_progress' ? (
                        <Loader2 aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
                      ) : (
                        <Circle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className={cn(
                          'min-w-0 flex-1 leading-5',
                          step.status === 'done' ? 'text-muted-foreground line-through' : 'text-foreground',
                        )}
                      >
                        {step.title}
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </div>
        )}

        {tab === 'files' && (
          <div data-slot="agent-files-panel" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={() => setCreatingFile((v) => !v)}
              >
                <FilePlus2 aria-hidden className="h-3.5 w-3.5" />
                {t('portal:agentFileNew')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={() => uploadRef.current?.click()}
              >
                <Upload aria-hidden className="h-3.5 w-3.5" />
                {t('portal:agentFileUpload')}
              </Button>
              <input
                ref={uploadRef}
                type="file"
                multiple
                accept=".txt,.md,.markdown,.json,.csv,.html,.htm,.svg,.js,.ts,.tsx,.jsx,.py,.rs,.go,.yaml,.yml,.toml,.sql,.css,.sh,.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  void onUploadFiles(e.target.files)
                  e.target.value = ''
                }}
              />
            </div>

            {creatingFile && (
              <div className="flex items-center gap-1.5 rounded-lg border border-border bg-muted/25 p-2">
                <Input
                  className="h-7 flex-1 font-mono text-base md:text-xs"
                  value={newPath}
                  placeholder="notes.md"
                  aria-label={t('portal:agentFilePathLabel')}
                  onChange={(e) => setNewPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleCreateFile()
                    }
                  }}
                />
                <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={handleCreateFile}>
                  {t('common:create')}
                </Button>
              </div>
            )}

            {fileList.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4 text-center text-xs leading-5 text-muted-foreground">
                {t('portal:agentFilesEmpty')}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap gap-1.5" role="list" aria-label={t('portal:agentTabFiles')}>
                  {fileList.map((f) => {
                    const selected = activeFile?.path === f.path
                    return (
                      <div
                        key={f.path}
                        role="listitem"
                        className={cn(
                          'inline-flex max-w-full items-center gap-1 rounded-lg border pl-2 pr-1 py-1 text-xs transition-colors',
                          selected
                            ? 'border-primary/50 bg-primary-subtle text-foreground'
                            : 'border-border/80 bg-background/60 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <button
                          type="button"
                          data-workspace-file={f.path}
                          onClick={() => onSelectFile(f.path)}
                          className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 font-mono text-[11px]"
                        >
                          {f.kind === 'image' ? (
                            <ImageIcon aria-hidden className="h-3 w-3 shrink-0" />
                          ) : (
                            <FileCode2 aria-hidden className="h-3 w-3 shrink-0" />
                          )}
                          <span className="truncate">{f.path}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={t('common:delete')}
                          onClick={() => onDeleteFile(f.path)}
                          className="cursor-pointer rounded p-0.5 text-muted-foreground hover:text-destructive-ink"
                        >
                          <Trash2 aria-hidden className="h-3 w-3" />
                        </button>
                      </div>
                    )
                  })}
                </div>

                {activeFile && (
                  <div data-slot="agent-file-viewer" className="flex flex-col gap-2 rounded-xl border border-border/80 bg-background/50 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <code className="truncate font-mono text-xs font-medium text-foreground">
                        {activeFile.path}
                      </code>
                      <div className="flex items-center gap-1">
                        {previewable && !isActiveImage && (
                          <Button
                            type="button"
                            size="xs"
                            variant={effectiveView === 'preview' ? 'default' : 'ghost'}
                            onClick={() => setViewMode('preview')}
                          >
                            <Eye aria-hidden className="h-3 w-3" />
                            {t('portal:agentFilePreview')}
                          </Button>
                        )}
                        {!isActiveImage && (
                          <>
                            <Button
                              type="button"
                              size="xs"
                              variant={effectiveView === 'code' ? 'default' : 'ghost'}
                              onClick={() => setViewMode('code')}
                            >
                              <Code2 aria-hidden className="h-3 w-3" />
                              {t('portal:agentFileCode')}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant={effectiveView === 'edit' ? 'default' : 'ghost'}
                              onClick={() => setViewMode('edit')}
                            >
                              <Pencil aria-hidden className="h-3 w-3" />
                              {t('common:edit')}
                            </Button>
                            <CopyButton value={activeFile.content} label={t('common:copy')} size="xs" />
                          </>
                        )}
                        <IconButton
                          icon={Download}
                          label={isActiveImage ? t('portal:agentImageDownload') : t('portal:agentFileDownload')}
                          onClick={() => {
                            if (isActiveImage) {
                              downloadImageAsset(activeFile.path, activeFile)
                            } else {
                              downloadText(activeFile.path.split('/').pop() || 'file.txt', activeFile.content)
                            }
                          }}
                          className="h-6 w-6"
                        />
                      </div>
                    </div>

                    {effectiveView === 'preview' && <FilePreview file={activeFile} />}

                    {effectiveView === 'code' && (
                      <pre className="max-h-80 overflow-auto rounded-lg border border-border/70 bg-muted/40 p-2.5 font-mono text-xs leading-5 text-foreground whitespace-pre-wrap break-words">
                        {activeFile.content || t('portal:agentFileEmptyContent')}
                      </pre>
                    )}

                    {effectiveView === 'edit' && (
                      <Textarea
                        rows={12}
                        spellCheck={false}
                        aria-label={activeFile.path}
                        value={activeFile.content}
                        onChange={(e) => onUpsertFile(activeFile.path, e.target.value)}
                      />
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === 'tools' && (
          <div data-slot="agent-tools-panel" className="flex flex-col gap-4">
            {/* 会话指标汇总 */}
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-border/70 bg-muted/25 p-2.5">
                <div className="text-[11px] text-muted-foreground">{t('portal:agentStatSteps')}</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
                  {telemetry.steps}
                </div>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/25 p-2.5">
                <div className="text-[11px] text-muted-foreground">{t('portal:agentStatToolCalls')}</div>
                <div className="mt-0.5 flex items-center gap-1.5 font-mono text-sm font-semibold text-foreground tabular-nums">
                  <span>{telemetry.toolCallsOk + telemetry.toolCallsErr}</span>
                  {telemetry.toolCallsErr > 0 && (
                    <Badge variant="destructive" className="min-h-4 px-1 py-0 text-[10px]">
                      {telemetry.toolCallsErr} err
                    </Badge>
                  )}
                </div>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/25 p-2.5">
                <div className="text-[11px] text-muted-foreground">{t('portal:agentStatTokens')}</div>
                <div className="mt-0.5 font-mono text-xs font-medium text-foreground tabular-nums">
                  {formatCount(telemetry.promptTokens, locale)} / {formatCount(telemetry.completionTokens, locale)}
                </div>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/25 p-2.5">
                <div className="text-[11px] text-muted-foreground">{t('portal:agentStatCost')}</div>
                <div className="mt-0.5 font-mono text-xs font-medium text-foreground tabular-nums">
                  {telemetry.totalCostMicro !== null
                    ? formatMoneyAggregate(telemetry.totalCostMicro, locale, true)
                    : '—'}
                </div>
              </div>
            </div>

            {/* 循环控制：执行策略 + 步数上限 */}
            <div className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-background/50 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Sliders aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t('portal:agentLoopControl')}</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">{t('portal:agentPolicyLabel')}</span>
                  <Select
                    size="sm"
                    aria-label={t('portal:agentPolicyLabel')}
                    value={policy}
                    onChange={(v) => onPolicyChange(v === 'approve' ? 'approve' : 'auto')}
                    options={[
                      { value: 'auto', label: t('portal:agentPolicyAuto') },
                      { value: 'approve', label: t('portal:agentPolicyApprove') },
                    ]}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">{t('portal:agentMaxStepsLabel')}</span>
                  <Select
                    size="sm"
                    aria-label={t('portal:agentMaxStepsLabel')}
                    value={String(maxSteps)}
                    onChange={(v) => onMaxStepsChange(Number(v) || 8)}
                    options={[4, 8, 12, 16].map((n) => ({
                      value: String(n),
                      label: t('portal:agentMaxStepsOption', { n }),
                    }))}
                  />
                </div>
              </div>
            </div>

            {/* Okapi 系统图片 API 配置（经同源数据面中继计费生图 / 改图） */}
            <div
              data-slot="agent-image-panel"
              className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-background/50 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                  <ImageIcon aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span className="truncate">{t('portal:agentImageSectionTitle')}</span>
                </div>
                <Badge
                  variant={imageModels.length > 0 ? 'success' : 'muted'}
                  className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]"
                >
                  {imageModels.length > 0
                    ? t('portal:agentImageModelsDetected', { n: imageModels.length })
                    : t('portal:agentImageModelsManual')}
                </Badge>
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] text-muted-foreground">
                  {t('portal:agentImageDefaultModelLabel')}
                </span>
                <Input
                  list={imageModels.length > 0 ? imageModelListId : undefined}
                  className="h-8 font-mono text-base md:text-xs"
                  aria-label={t('portal:agentImageDefaultModelLabel')}
                  value={defaultImageModel}
                  placeholder={imageModels[0] || t('portal:agentImageDefaultModelPlaceholder')}
                  onChange={(e) => onDefaultImageModelChange(e.target.value)}
                />
                {imageModels.length > 0 && (
                  <datalist id={imageModelListId}>
                    {imageModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </div>

              <Switch
                variant="card"
                label={t('portal:agentImageConfirmLabel')}
                description={t('portal:agentImageConfirmDesc')}
                checked={confirmImageCalls}
                onChange={() => onConfirmImageCallsChange(!confirmImageCalls)}
              />

              <p className="text-[11px] leading-4 text-muted-foreground">
                {t('portal:agentImageRelayHint')}
              </p>
            </div>

            {/* Okapi 系统 MCP 控制面（按当前账号 RBAC 动态发现） */}
            <div
              data-slot="agent-mcp-panel"
              className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-background/50 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                  <Server aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span className="truncate">{t('portal:agentMcpSectionTitle')}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Badge
                    variant={mcpError ? 'warning' : mcpLoading ? 'muted' : 'success'}
                    className="min-h-4 px-1.5 py-0 text-[10px]"
                  >
                    {mcpError
                      ? t('portal:agentMcpStatusError')
                      : mcpLoading
                        ? t('portal:agentMcpStatusLoading')
                        : t('portal:agentMcpStatusConnected', { n: mcpCount })}
                  </Badge>
                  <IconButton
                    icon={RefreshCw}
                    label={t('portal:agentMcpRefresh')}
                    onClick={onRefreshMcp}
                    className="h-6 w-6"
                  />
                </div>
              </div>

              <Switch
                variant="card"
                label={t('portal:agentMcpEnableLabel')}
                description={t('portal:agentMcpEnableDesc')}
                checked={mcpEnabled}
                onChange={onToggleMcp}
              />

              {mcpError && (
                <p className="text-[11px] leading-4 text-warning-ink">{t('portal:agentMcpErrorHint')}</p>
              )}

              {mcpCatalog && (
                <>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>
                      {t('portal:agentMcpSummary', {
                        read: mcpCatalog.readCount,
                        write: mcpCatalog.writeCount,
                      })}
                    </span>
                  </div>
                  <div className="flex items-start gap-1.5 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2 text-[11px] leading-4 text-muted-foreground">
                    <ShieldCheck aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                    <span>{t('portal:agentMcpWriteGuardHint')}</span>
                  </div>
                  {mcpCatalog.hasAdminTools && mcpCatalog.writeCount === 0 && (
                    <p className="text-[11px] leading-4 text-muted-foreground">
                      {t('portal:agentMcpWriteOffHint')}
                    </p>
                  )}
                  {mcpCatalog.tools.length > 0 && (
                    <details className="group rounded-lg border border-border/60 bg-background/60">
                      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 [&::-webkit-details-marker]:hidden">
                        <ChevronRight
                          aria-hidden
                          className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                        />
                        <span>{t('portal:agentMcpListToggle', { n: mcpCatalog.tools.length })}</span>
                      </summary>
                      <ul
                        data-slot="agent-mcp-tool-list"
                        className="max-h-52 divide-y divide-border/50 overflow-y-auto border-t border-border/60"
                      >
                        {mcpCatalog.tools.map((tool) => (
                          <li key={tool.name} className="flex flex-col gap-0.5 px-2.5 py-1.5 text-[11px]">
                            <div className="flex items-center justify-between gap-2">
                              <code className="truncate font-mono font-medium text-foreground">
                                {tool.name}
                              </code>
                              <Badge
                                variant={tool.readOnly ? 'info' : 'warning'}
                                className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]"
                              >
                                {tool.readOnly
                                  ? t('portal:agentMcpReadBadge')
                                  : t('portal:agentMcpWriteBadge')}
                              </Badge>
                            </div>
                            {tool.description && (
                              <span className="line-clamp-2 text-[10.5px] leading-4 text-muted-foreground">
                                {tool.description}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </>
              )}
            </div>

            {/* 内置工具组开关 */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-foreground">{t('portal:agentBuiltinToolsTitle')}</span>
              {ALL_AGENT_TOOL_GROUPS.map((group) => (
                <Switch
                  key={group}
                  variant="card"
                  label={t(`portal:agentToolGroup_${group}`)}
                  description={TOOL_GROUP_NAMES[group]}
                  checked={enabledGroups.includes(group)}
                  onChange={() => onToggleGroup(group)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
