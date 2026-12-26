import type { PricingModel } from '@/features/public-pricing/types'
import { getKey, getLoginMode } from '@/lib/api'

/// 工具调用产出的图片缩略预览引用（仅保存轻量元数据，严禁把大图 base64 写入 sessionStorage 或回传模型上下文）。
export interface ToolCallImagePreview {
  path: string
  assetId?: string
  url?: string
  mimeType: string
  sizeBytes?: number
  revisedPrompt?: string
}

/// 浏览器当前标签页内存中的图片二进制资产记录（通过 ObjectURL 渲染，支持零拷贝预览、下载与二次改图）。
export interface ImageAssetRecord {
  id: string
  src: string
  mimeType: string
  sizeBytes?: number
  blob?: Blob
  remoteUrl?: string
  revisedPrompt?: string
}

export interface WorkspaceImageRef {
  path: string
  content: string
  updatedAt: number
  kind?: 'text' | 'image'
  mimeType?: string
  sizeBytes?: number
  imageAssetId?: string
  imageUrl?: string
}

export interface ImageToolExecResult {
  ok: boolean
  output: string
  durationMs: number
  nextFiles?: Record<string, WorkspaceImageRef>
  artifactPath?: string
  images?: ToolCallImagePreview[]
}

export interface ImageToolContext {
  files: Record<string, WorkspaceImageRef>
  selectedKeyId: number | null
  defaultImageModel: string
  imageModels: string[]
}

export const IMAGE_TOOL_NAMES = ['generate_image', 'edit_image'] as const
export type ImageToolName = (typeof IMAGE_TOOL_NAMES)[number]

const IMAGE_TOOL_SET = new Set<string>(IMAGE_TOOL_NAMES)

/// 同步生图/改图超时（毫秒）：对齐控制面 2 分钟上限，避免高分辨率生图过早断开。
const IMAGE_CALL_TIMEOUT_MS = 120_000

/// 单次 Agent 调用最多生成张数，防止模型误传大 n 造成意外高额消费。
export const MAX_AGENT_IMAGE_N = 4

/// 工作区本地图片上传上限（10 MB，留足空间给改图 JSON base64 编码后低于 16 MB 路由上限）。
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024

/// 单个浏览器标签页内存中最多保留的图片资产数（超限按 FIFO 回收 ObjectURL）。
const MAX_CACHED_ASSETS = 96

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const IMAGE_EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}
const IMAGE_MODEL_HINT_RE =
  /(?:^|[/._-])(dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|midjourney|ideogram|recraft|kolors|cogview|wanx|seedream|jimeng|qwen-image|grok-imagine|playground-v|image-gen|flash-image|pro-image)|-image(?:$|[-._0-9])/i

const assetStore = new Map<string, ImageAssetRecord>()
let assetSeq = 1

export function isImageToolName(name: string): name is ImageToolName {
  return IMAGE_TOOL_SET.has(name)
}

export function isImageExtension(ext: string): boolean {
  return ext.toLowerCase() in IMAGE_EXT_TO_MIME
}

export function isImageUploadFile(file: File): boolean {
  if (ALLOWED_IMAGE_MIMES.has(file.type.toLowerCase())) return true
  const dot = file.name.lastIndexOf('.')
  return dot >= 0 && isImageExtension(file.name.slice(dot + 1))
}

/// 严格校验图片渲染地址协议：仅放行同标签页 blob:、安全栅格 data:image/* 与 https://（含本地回环 http）。
export function isSafeImageSrc(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('blob:')) return true
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) return true
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return true
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function nextAssetId(): string {
  return `img_${Date.now().toString(36)}_${assetSeq++}`
}

function evictOverflowAssets(): void {
  while (assetStore.size > MAX_CACHED_ASSETS) {
    const oldestKey = assetStore.keys().next().value
    if (oldestKey === undefined) break
    const record = assetStore.get(oldestKey)
    assetStore.delete(oldestKey)
    if (record?.src.startsWith('blob:')) {
      URL.revokeObjectURL(record.src)
    }
  }
}

export function registerImageBlob(blob: Blob, mimeType: string, revisedPrompt?: string): ImageAssetRecord {
  const safeMime = ALLOWED_IMAGE_MIMES.has(mimeType.toLowerCase()) ? mimeType.toLowerCase() : 'image/png'
  const typedBlob = blob.type === safeMime ? blob : new Blob([blob], { type: safeMime })
  const record: ImageAssetRecord = {
    id: nextAssetId(),
    src: URL.createObjectURL(typedBlob),
    mimeType: safeMime,
    sizeBytes: typedBlob.size,
    blob: typedBlob,
    revisedPrompt,
  }
  assetStore.set(record.id, record)
  evictOverflowAssets()
  return record
}

export function registerRemoteImage(url: string, mimeType = 'image/png', revisedPrompt?: string): ImageAssetRecord | null {
  if (!isSafeImageSrc(url)) return null
  const record: ImageAssetRecord = {
    id: nextAssetId(),
    src: url,
    mimeType,
    remoteUrl: url,
    revisedPrompt,
  }
  assetStore.set(record.id, record)
  evictOverflowAssets()
  return record
}

export function getImageAsset(assetId: string | undefined): ImageAssetRecord | null {
  if (!assetId) return null
  return assetStore.get(assetId) ?? null
}

export function resolveImageSrc(ref: {
  assetId?: string
  imageAssetId?: string
  url?: string
  imageUrl?: string
}): string | null {
  const id = ref.assetId ?? ref.imageAssetId
  const cached = getImageAsset(id)
  if (cached && isSafeImageSrc(cached.src)) return cached.src
  const fallbackUrl = ref.url ?? ref.imageUrl
  if (isSafeImageSrc(fallbackUrl)) return fallbackUrl
  return null
}

export function revokeImageAssets(assetIds: Iterable<string>): void {
  for (const id of assetIds) {
    const record = assetStore.get(id)
    if (!record) continue
    assetStore.delete(id)
    if (record.src.startsWith('blob:')) {
      URL.revokeObjectURL(record.src)
    }
  }
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function downloadImageAsset(
  path: string,
  ref: { assetId?: string; imageAssetId?: string; url?: string; imageUrl?: string },
): boolean {
  const src = resolveImageSrc(ref)
  if (!src) return false
  const filename = path.split('/').pop() || 'image.png'
  const a = document.createElement('a')
  a.href = src
  a.download = filename
  if (!src.startsWith('blob:') && !src.startsWith('data:')) {
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
  }
  document.body.appendChild(a)
  a.click()
  a.remove()
  return true
}

function normalizePath(raw: string): string | null {
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (cleaned === '' || cleaned.length > 160 || cleaned.startsWith('/') || cleaned.endsWith('/')) return null
  const segments = cleaned.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..' || [...s].some((ch) => ch.charCodeAt(0) < 0x20))) {
    return null
  }
  return segments.join('/')
}

export function createWorkspaceImageFromFile(
  file: File,
  rawPath = file.name,
): { file: WorkspaceImageRef; asset: ImageAssetRecord } | { error: 'too_large' | 'unsupported' | 'invalid_path' } {
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) return { error: 'too_large' }
  const dot = file.name.lastIndexOf('.')
  const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  const mimeType = ALLOWED_IMAGE_MIMES.has(file.type.toLowerCase())
    ? file.type.toLowerCase()
    : (IMAGE_EXT_TO_MIME[ext] ?? '')
  if (!mimeType) return { error: 'unsupported' }
  const normalized = normalizePath(rawPath)
  if (!normalized) return { error: 'invalid_path' }
  const asset = registerImageBlob(file, mimeType)
  return {
    asset,
    file: {
      path: normalized,
      content: `[Image: ${mimeType}, ${formatBytes(file.size)}]`,
      updatedAt: Date.now(),
      kind: 'image',
      mimeType,
      sizeBytes: file.size,
      imageAssetId: asset.id,
    },
  }
}

/// 识别模型目录中的图片生成模型：优先采信管理员配置的 `catalog_config.kind` / `output_modalities` /
/// `modality_ratios.image_output`，缺失元数据时按主流画图模型命名兜底。
export function isImageGenerationModel(model: PricingModel): boolean {
  const kind = model.catalog_config?.kind
  if (typeof kind === 'string' && kind.trim() !== '') {
    return kind === 'image_generation'
  }
  const outModalities = model.catalog_config?.output_modalities
  if (Array.isArray(outModalities) && outModalities.length > 0) {
    return outModalities.includes('image')
  }
  if (model.modality_ratios?.image_output != null) {
    return true
  }
  return IMAGE_MODEL_HINT_RE.test(model.model)
}

export function pickImageModels(catalog: PricingModel[], availableModels: string[]): PricingModel[] {
  const allowed = new Set(availableModels)
  return catalog
    .filter((m) => (allowed.size === 0 || allowed.has(m.model)) && isImageGenerationModel(m))
    .sort((a, b) => a.model.localeCompare(b.model, undefined, { numeric: true }))
}

function detectImageMime(bytes: Uint8Array, hint?: string): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (hint && ALLOWED_IMAGE_MIMES.has(hint.toLowerCase())) return hint.toLowerCase()
  return 'image/png'
}

function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
    default:
      return 'png'
  }
}

function mimeFromOutputFormat(format: unknown): string | undefined {
  if (typeof format !== 'string') return undefined
  switch (format.trim().toLowerCase()) {
    case 'png':
      return 'image/png'
    case 'jpeg':
    case 'jpg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    default:
      return undefined
  }
}

function base64ToBytes(raw: string): Uint8Array {
  const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1
  const clean = (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s+/g, '')
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)))
  }
  return btoa(parts.join(''))
}

async function resolveWorkspaceImageDataUrl(file: WorkspaceImageRef): Promise<string | null> {
  const asset = getImageAsset(file.imageAssetId)
  if (asset?.blob) {
    if (asset.blob.size > MAX_IMAGE_UPLOAD_BYTES) return null
    const buf = new Uint8Array(await asset.blob.arrayBuffer())
    const mime = detectImageMime(buf, asset.mimeType || file.mimeType)
    return `data:${mime};base64,${bytesToBase64(buf)}`
  }
  const url = asset?.remoteUrl ?? file.imageUrl
  if (isSafeImageSrc(url) && !url.startsWith('blob:')) {
    return url
  }
  return null
}

function allocateImagePath(
  files: Record<string, WorkspaceImageRef>,
  prefix: 'gen' | 'edit',
  ext: string,
  requestedPath: string | undefined,
  index: number,
  total: number,
): string {
  if (requestedPath) {
    const norm = normalizePath(requestedPath)
    if (norm) {
      const dot = norm.lastIndexOf('.')
      const hasImageExt = dot > norm.lastIndexOf('/') && isImageExtension(norm.slice(dot + 1))
      const base = hasImageExt ? norm.slice(0, dot) : norm
      const finalExt = hasImageExt ? norm.slice(dot + 1).toLowerCase() : ext
      return total > 1 ? `${base}-${index + 1}.${finalExt}` : `${base}.${finalExt}`
    }
  }
  for (let seq = 1; seq < 10_000; seq++) {
    const candidate = `images/${prefix}-${String(seq).padStart(3, '0')}.${ext}`
    if (!(candidate in files)) return candidate
  }
  return `images/${prefix}-${Date.now()}.${ext}`
}

function createLinkedSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
  timedOut: () => boolean
} {
  const controller = new AbortController()
  let didTimeout = false
  const timer = setTimeout(() => {
    didTimeout = true
    controller.abort()
  }, timeoutMs)
  const onParentAbort = () => controller.abort()
  if (parent) {
    if (parent.aborted) {
      controller.abort()
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
    timedOut: () => didTimeout,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface RawImageResponse {
  created?: number
  data?: Array<{
    b64_json?: string
    url?: string
    revised_prompt?: string
  }>
  usage?: Record<string, unknown>
  error?: {
    code?: string
    type?: string
    param?: string
    message?: string
  }
}

/// 调用同源 Playground 图片中继接口（`/api/me/playground/images/generations` 或 `/edits`），
/// 产出图片自动落入浏览器内存资产库与虚拟工作区，仅将轻量元数据 JSON 回传给聊天模型。
export async function executeImageTool(
  name: ImageToolName,
  rawArgs: string,
  ctx: ImageToolContext,
  parentSignal?: AbortSignal,
): Promise<ImageToolExecResult> {
  const start = performance.now()
  const elapsed = () => Math.max(1, Math.round(performance.now() - start))
  const fail = (payload: Record<string, unknown>): ImageToolExecResult => ({
    ok: false,
    output: JSON.stringify(payload, null, 2),
    durationMs: elapsed(),
  })

  const key = getKey()
  if (!key && getLoginMode() !== 'account') {
    return fail({ error: 'Not authenticated' })
  }

  let args: Record<string, unknown> = {}
  if (rawArgs.trim() !== '') {
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      if (!isRecord(parsed)) {
        return fail({ error: 'Tool arguments must be a JSON object' })
      }
      args = parsed
    } catch (err) {
      return fail({
        error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (prompt === '') {
    return fail({ error: 'prompt is required and must be non-empty' })
  }

  const requestedModel = typeof args.model === 'string' ? args.model.trim() : ''
  const model = requestedModel || ctx.defaultImageModel.trim() || ctx.imageModels[0] || ''
  if (model === '') {
    return fail({
      error:
        'No image model specified and no default image generation model detected. Call lookup_models(kind="image") or ask the user to configure a default image model in the Tools panel.',
    })
  }

  const rawN = typeof args.n === 'number' && Number.isInteger(args.n) ? args.n : 1
  const n = Math.min(Math.max(rawN, 1), MAX_AGENT_IMAGE_N)
  const size = typeof args.size === 'string' && args.size.trim() !== '' ? args.size.trim() : undefined
  const quality = typeof args.quality === 'string' && args.quality.trim() !== '' ? args.quality.trim() : undefined
  const background =
    typeof args.background === 'string' && args.background.trim() !== '' ? args.background.trim() : undefined
  const outputFormat =
    typeof args.output_format === 'string' && args.output_format.trim() !== '' ? args.output_format.trim() : undefined
  const style = typeof args.style === 'string' && args.style.trim() !== '' ? args.style.trim() : undefined
  const requestedPath =
    typeof args.output_path === 'string' && args.output_path.trim() !== '' ? args.output_path.trim() : undefined

  const payload: Record<string, unknown> = {
    model,
    prompt,
    n,
    ...(size ? { size } : {}),
    ...(quality ? { quality } : {}),
    ...(background ? { background } : {}),
    ...(outputFormat ? { output_format: outputFormat } : {}),
    ...(style ? { style } : {}),
  }

  const endpoint =
    name === 'edit_image' ? '/api/me/playground/images/edits' : '/api/me/playground/images/generations'

  if (name === 'edit_image') {
    const rawPaths: string[] = []
    if (typeof args.image_path === 'string' && args.image_path.trim() !== '') {
      rawPaths.push(args.image_path.trim())
    }
    if (Array.isArray(args.image_paths)) {
      for (const item of args.image_paths) {
        if (typeof item === 'string' && item.trim() !== '') rawPaths.push(item.trim())
      }
    }
    if (rawPaths.length === 0) {
      return fail({ error: 'edit_image requires image_path (or image_paths[]) pointing to a workspace image' })
    }
    const images: Array<{ image_url: string }> = []
    for (const rawPath of rawPaths.slice(0, 4)) {
      const norm = normalizePath(rawPath)
      const file = norm ? ctx.files[norm] : undefined
      if (!file || file.kind !== 'image') {
        return fail({ error: `Workspace image not found: ${rawPath}` })
      }
      const dataUrl = await resolveWorkspaceImageDataUrl(file)
      if (!dataUrl) {
        return fail({
          error: `Image data for "${file.path}" is no longer available in this tab (or exceeds 10 MB). Ask the user to re-upload or regenerate it.`,
        })
      }
      images.push({ image_url: dataUrl })
    }
    payload.images = images

    if (typeof args.mask_path === 'string' && args.mask_path.trim() !== '') {
      const normMask = normalizePath(args.mask_path)
      const maskFile = normMask ? ctx.files[normMask] : undefined
      if (!maskFile || maskFile.kind !== 'image') {
        return fail({ error: `Workspace mask image not found: ${args.mask_path}` })
      }
      const maskUrl = await resolveWorkspaceImageDataUrl(maskFile)
      if (!maskUrl) {
        return fail({ error: `Mask image data for "${maskFile.path}" is unavailable.` })
      }
      payload.mask = { image_url: maskUrl }
    }
  }

  const linked = createLinkedSignal(parentSignal, IMAGE_CALL_TIMEOUT_MS)
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'same-origin',
      signal: linked.signal,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        'Content-Type': 'application/json',
        ...(ctx.selectedKeyId !== null ? { 'X-Okapi-Playground-Key': String(ctx.selectedKeyId) } : {}),
      },
      body: JSON.stringify(payload),
    })

    let body: RawImageResponse | null = null
    try {
      body = (await response.json()) as RawImageResponse
    } catch {
      body = null
    }

    if (!response.ok) {
      return fail({
        error: body?.error?.message || body?.error?.code || `Image API returned HTTP ${response.status}`,
        code: body?.error?.code ?? body?.error?.type ?? `http_${response.status}`,
        ...(body?.error?.param ? { param: body.error.param } : {}),
        status: response.status,
        model,
      })
    }

    const items = Array.isArray(body?.data) ? body.data : []
    if (items.length === 0) {
      return fail({ error: 'Image API returned an empty data array', model })
    }

    const nextFiles: Record<string, WorkspaceImageRef> = { ...ctx.files }
    const previews: ToolCallImagePreview[] = []
    const summaryFiles: Array<{
      path: string
      mime_type: string
      size_bytes?: number
      revised_prompt?: string
    }> = []
    const formatHint = mimeFromOutputFormat(outputFormat)
    const prefix = name === 'edit_image' ? 'edit' : 'gen'

    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const revisedPrompt = typeof item?.revised_prompt === 'string' ? item.revised_prompt : undefined

      if (typeof item?.b64_json === 'string' && item.b64_json.trim() !== '') {
        let bytes: Uint8Array
        try {
          bytes = base64ToBytes(item.b64_json)
        } catch {
          return fail({ error: `Invalid base64 image payload at index ${i}`, model })
        }
        const mimeType = detectImageMime(bytes, formatHint)
        const ext = extensionForMime(mimeType)
        const path = allocateImagePath(nextFiles, prefix, ext, requestedPath, i, items.length)
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType })
        const asset = registerImageBlob(blob, mimeType, revisedPrompt)
        nextFiles[path] = {
          path,
          content: `[Image: ${mimeType}, ${formatBytes(blob.size)}]`,
          updatedAt: Date.now(),
          kind: 'image',
          mimeType,
          sizeBytes: blob.size,
          imageAssetId: asset.id,
        }
        previews.push({
          path,
          assetId: asset.id,
          mimeType,
          sizeBytes: blob.size,
          revisedPrompt,
        })
        summaryFiles.push({
          path,
          mime_type: mimeType,
          size_bytes: blob.size,
          ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
        })
      } else if (typeof item?.url === 'string' && item.url.trim() !== '') {
        const safeUrl = item.url.trim()
        if (!isSafeImageSrc(safeUrl)) {
          return fail({ error: `Image API returned an unsupported URL scheme at index ${i}`, model })
        }
        const mimeType = formatHint ?? 'image/png'
        const ext = extensionForMime(mimeType)
        const path = allocateImagePath(nextFiles, prefix, ext, requestedPath, i, items.length)
        const asset = registerRemoteImage(safeUrl, mimeType, revisedPrompt)
        nextFiles[path] = {
          path,
          content: `[Image URL: ${safeUrl}]`,
          updatedAt: Date.now(),
          kind: 'image',
          mimeType,
          imageAssetId: asset?.id,
          imageUrl: safeUrl,
        }
        previews.push({
          path,
          assetId: asset?.id,
          url: safeUrl,
          mimeType,
          revisedPrompt,
        })
        summaryFiles.push({
          path,
          mime_type: mimeType,
          ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
        })
      }
    }

    if (previews.length === 0) {
      return fail({ error: 'Image API response contained no usable b64_json or url entries', model })
    }

    return {
      ok: true,
      output: JSON.stringify(
        {
          ok: true,
          endpoint: name === 'edit_image' ? '/v1/images/edits' : '/v1/images/generations',
          model,
          count: previews.length,
          files: summaryFiles,
          ...(body?.usage ? { usage: body.usage } : {}),
          note: 'Images are saved in the workspace and rendered directly in the chat UI. Reference them by workspace path.',
        },
        null,
        2,
      ),
      durationMs: elapsed(),
      nextFiles,
      artifactPath: previews[0].path,
      images: previews,
    }
  } catch (err) {
    if (parentSignal?.aborted) {
      return fail({ error: 'Image generation cancelled by user', code: 'aborted' })
    }
    if (linked.timedOut()) {
      return fail({
        error: `Image API request timed out after ${Math.round(IMAGE_CALL_TIMEOUT_MS / 1000)}s`,
        code: 'timeout',
      })
    }
    return fail({ error: err instanceof Error ? err.message : String(err), code: 'network' })
  } finally {
    linked.cleanup()
  }
}
