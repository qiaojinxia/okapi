import { memo, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from '@/components/ui/copy-button'

/// 助手回复的轻量 markdown 渲染（不引入 markdown 库，也不用 `dangerouslySetInnerHTML`）。
///
/// 模型回复里最常见的就是代码块、列表、加粗、行内代码、链接和表格；其余语法按原文显示即可。
/// 全部输出 React 元素，文本由 React 转义；链接只放行 http(s) / mailto，杜绝 `javascript:`。
/// 流式期间正文是残缺的：未闭合的代码围栏按"代码一直延续到末尾"处理，下一块到达再续上。

export type Block =
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'rule' }
  | { kind: 'para'; text: string }

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

const splitRow = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())

function isClosingFence(line: string, marker: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < marker.length) return false
  const ch = marker[0]
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== ch) return false
  }
  return true
}

/// 把一段 markdown 切成块。纯函数，便于单测。
export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length > 0) blocks.push({ kind: 'para', text: para.join('\n') })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      const marker = fence[1]
      const body: string[] = []
      i++
      while (i < lines.length && !isClosingFence(lines[i], marker)) body.push(lines[i++])
      blocks.push({ kind: 'code', lang: fence[2], text: body.join('\n') })
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] })
      continue
    }
    if (RULE.test(line)) {
      flush()
      blocks.push({ kind: 'rule' })
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush()
      const head = splitRow(line)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') rows.push(splitRow(lines[i++]))
      i--
      blocks.push({ kind: 'table', head, rows })
      continue
    }
    const quote = QUOTE.exec(line)
    if (quote) {
      flush()
      const body = [quote[1]]
      while (i + 1 < lines.length && QUOTE.test(lines[i + 1])) body.push(QUOTE.exec(lines[++i])![1])
      blocks.push({ kind: 'quote', text: body.join('\n') })
      continue
    }
    const item = LIST.exec(line)
    if (item) {
      flush()
      const ordered = /\d/.test(item[2])
      const items = [item[3]]
      // 缩进的后续行并入上一条；遇到同类标记开新条；空行或其他块结束列表
      while (i + 1 < lines.length) {
        const next = lines[i + 1]
        const nextItem = LIST.exec(next)
        if (nextItem && /\d/.test(nextItem[2]) === ordered) {
          items.push(nextItem[3])
        } else if (/^\s+\S/.test(next) && !nextItem) {
          items[items.length - 1] += `\n${next.trim()}`
        } else break
        i++
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }
    para.push(line)
  }
  flush()
  return blocks
}

const INLINE = new RegExp(
  [
    '`([^`\\n]+)`', // 1 行内代码
    '\\*\\*([^\\s*](?:[^*]*[^\\s*])?)\\*\\*', // 2 加粗
    '\\*([^\\s*](?:[^*\\n]*[^\\s*])?)\\*', // 3 斜体（不处理下划线：snake_case 标识符太常见）
    '\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+|mailto:[^\\s)]+)\\)', // 4 文字 5 地址
    '(https?:\\/\\/[^\\s<>]*[^\\s<>.,;:!?)"\'\\]，。；：！？）])', // 6 裸链接
  ].join('|'),
  'g',
)

const LINK_CLASS = 'text-primary-ink underline underline-offset-2 break-all hover:opacity-80'

/// 行内语法：行内代码 / 加粗 / 斜体 / 链接。代码内不再解析；加粗、斜体、链接文字可嵌套。
export function renderInline(text: string, keyPrefix = 'i'): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let n = 0
  for (const m of text.matchAll(INLINE)) {
    const index = m.index ?? 0
    if (index > last) out.push(text.slice(last, index))
    const key = `${keyPrefix}-${n++}`
    if (m[1] !== undefined) out.push(<code key={key} className="rounded bg-foreground/10 px-1 py-0.5 font-mono text-[0.85em]">{m[1]}</code>)
    else if (m[2] !== undefined) out.push(<strong key={key} className="font-semibold">{renderInline(m[2], key)}</strong>)
    else if (m[3] !== undefined) out.push(<em key={key}>{renderInline(m[3], key)}</em>)
    else if (m[4] !== undefined) out.push(<a key={key} href={m[5]} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>{renderInline(m[4], key)}</a>)
    else out.push(<a key={key} href={m[6]} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>{m[6]}</a>)
    last = index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const { t } = useTranslation()
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border bg-muted/50 text-foreground first:mt-0 last:mb-0">
      <div className="flex items-center justify-between border-b border-border/70 bg-muted/60 py-0.5 pl-3 pr-1">
        <span className="font-mono text-[11px] text-muted-foreground">{lang || t('portal:playgroundCodeText')}</span>
        <CopyButton value={text} label={t('portal:playgroundCopyCode')} size="xs" />
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-5"><code>{text}</code></pre>
    </div>
  )
}

const HEADING_SIZE = ['text-base', 'text-base', 'text-sm', 'text-sm', 'text-sm', 'text-sm']

function sameBlock(a: Block, b: Block): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'rule':
      return true
    case 'code':
      return b.kind === 'code' && a.lang === b.lang && a.text === b.text
    case 'heading':
      return b.kind === 'heading' && a.level === b.level && a.text === b.text
    case 'quote':
      return b.kind === 'quote' && a.text === b.text
    case 'para':
      return b.kind === 'para' && a.text === b.text
    case 'list':
      return (
        b.kind === 'list' &&
        a.ordered === b.ordered &&
        a.items.length === b.items.length &&
        a.items.every((item, idx) => item === b.items[idx])
      )
    case 'table':
      return (
        b.kind === 'table' &&
        a.head.length === b.head.length &&
        a.rows.length === b.rows.length &&
        a.head.every((cell, idx) => cell === b.head[idx]) &&
        a.rows.every((row, rIdx) => row.length === b.rows[rIdx].length && row.every((cell, cIdx) => cell === b.rows[rIdx][cIdx]))
      )
  }
}

/// 单个内容块按值记忆：长回复流式追加时，前方已完成的段落、代码块与表格全部跳过行内正则解析与 DOM diff。
const MarkdownBlock = memo(
  function MarkdownBlock({ block, blockKey }: { block: Block; blockKey: string }) {
    switch (block.kind) {
      case 'code':
        return <CodeBlock lang={block.lang} text={block.text} />
      case 'heading':
        return <p className={`pt-1 font-semibold ${HEADING_SIZE[block.level - 1]}`}>{renderInline(block.text, blockKey)}</p>
      case 'rule':
        return <hr className="border-border" />
      case 'quote':
        return <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-3 text-muted-foreground">{renderInline(block.text, blockKey)}</blockquote>
      case 'list': {
        const List = block.ordered ? 'ol' : 'ul'
        return (
          <List className={`space-y-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
            {block.items.map((item, i) => <li key={i} className="whitespace-pre-wrap pl-0.5">{renderInline(item, `${blockKey}-${i}`)}</li>)}
          </List>
        )
      }
      case 'table':
        return (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full border-collapse text-xs">
              <thead className="bg-muted/60">
                <tr>{block.head.map((cell, i) => <th key={i} scope="col" className="border-b border-border px-2.5 py-1.5 text-left font-semibold">{renderInline(cell, `${blockKey}-h${i}`)}</th>)}</tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r} className="border-b border-border/60 last:border-0">
                    {block.head.map((_, c) => <td key={c} className="px-2.5 py-1.5 align-top">{renderInline(row[c] ?? '', `${blockKey}-${r}-${c}`)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      default:
        return <p className="whitespace-pre-wrap">{renderInline(block.text, blockKey)}</p>
    }
  },
  (prev, next) => prev.blockKey === next.blockKey && sameBlock(prev.block, next.block),
)

/// 在字符串中扫描处于代码围栏之外的最后一个 `\n\n` 边界，用于流式增量解析复用已完成前缀块（O(N²) → O(N)）。
function findSafeSplitOffset(normalized: string): number {
  let inFence: string | null = null
  let inList = false
  let lastBreak = 0
  let pos = 0
  const len = normalized.length
  while (pos < len) {
    const nl = normalized.indexOf('\n', pos)
    const end = nl === -1 ? len : nl
    const line = normalized.slice(pos, end)
    if (inFence === null) {
      if (line.trim() === '') {
        inList = false
        if (nl !== -1) lastBreak = nl + 1
      } else if (LIST.test(line)) {
        inList = true
      } else if (inList && /^\s+\S/.test(line)) {
        // 列表缩进续行与 parseBlocks 一致，不在此开启围栏
      } else {
        inList = false
        const fence = FENCE.exec(line)
        if (fence) {
          inFence = fence[1]
        }
      }
    } else if (isClosingFence(line, inFence)) {
      inFence = null
    }
    if (nl === -1) break
    pos = nl + 1
  }
  return lastBreak
}

/// 渲染一整段回复。每个块各占一个元素，块间距由 `space-y` 统一。
/// 按原文记忆 + 增量前缀缓存：流式追加时只重解析最后一个未定稿块，避免长回复每帧 O(N²) 扫描。
export const Markdown = memo(function Markdown({ source }: { source: string }) {
  const cacheRef = useRef<{ prefix: string; prefixBlocks: Block[] }>({ prefix: '', prefixBlocks: [] })
  const normalized = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source
  let blocks: Block[]
  let nextCache: { prefix: string; prefixBlocks: Block[] } | null = null
  const prev = cacheRef.current
  if (prev.prefix.length > 0 && normalized.startsWith(prev.prefix)) {
    const tail = normalized.slice(prev.prefix.length)
    const relSplit = findSafeSplitOffset(tail)
    if (relSplit > 0) {
      const newlyCommitted = parseBlocks(tail.slice(0, relSplit))
      const nextPrefix = prev.prefix + tail.slice(0, relSplit)
      const nextPrefixBlocks = [...prev.prefixBlocks, ...newlyCommitted]
      nextCache = { prefix: nextPrefix, prefixBlocks: nextPrefixBlocks }
      const rest = tail.slice(relSplit)
      blocks = rest ? [...nextPrefixBlocks, ...parseBlocks(rest)] : nextPrefixBlocks
    } else {
      blocks = tail ? [...prev.prefixBlocks, ...parseBlocks(tail)] : prev.prefixBlocks
    }
  } else {
    const split = findSafeSplitOffset(normalized)
    if (split > 0) {
      const prefix = normalized.slice(0, split)
      const prefixBlocks = parseBlocks(prefix)
      nextCache = { prefix, prefixBlocks }
      const rest = normalized.slice(split)
      blocks = rest ? [...prefixBlocks, ...parseBlocks(rest)] : prefixBlocks
    } else {
      if (prev.prefix.length > 0) nextCache = { prefix: '', prefixBlocks: [] }
      blocks = parseBlocks(normalized)
    }
  }
  useEffect(() => {
    if (nextCache) cacheRef.current = nextCache
  }, [nextCache])
  return (
    <div className="space-y-2 break-words [overflow-wrap:anywhere]">
      {blocks.map((block, index) => {
        const key = `b${index}`
        return <MarkdownBlock key={key} block={block} blockKey={key} />
      })}
    </div>
  )
})
