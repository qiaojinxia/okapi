import type { AgentPlanStep, WorkspaceFile } from './agent-tools'
import type { Turn } from './use-chat-stream'

export type PlaygroundMode = 'chat' | 'agent'

export interface PlaygroundSession {
  id: string
  title: string
  mode: PlaygroundMode
  turns: Turn[]
  files: Record<string, WorkspaceFile>
  plan: AgentPlanStep[]
  updatedAt: number
}

const MAX_SESSIONS = 16
const MAX_SESSIONS_CHARS = 900_000
const sessionsKey = (userId: number) => `okapi.playground.sessions.${userId}`
const activeKey = (userId: number) => `okapi.playground.activeSession.${userId}`

export function makeSessionId(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function createSession(mode: PlaygroundMode, initialTurns: Turn[] = []): PlaygroundSession {
  return {
    id: makeSessionId(),
    title: deriveSessionTitle(initialTurns),
    mode,
    turns: initialTurns,
    files: {},
    plan: [],
    updatedAt: Date.now(),
  }
}

export function deriveSessionTitle(turns: Turn[]): string {
  const firstUser = turns.find((t) => t.role === 'user' && t.content.trim() !== '')
  if (!firstUser) return ''
  const singleLine = firstUser.content.replace(/\s+/g, ' ').trim()
  return singleLine.length > 48 ? `${singleLine.slice(0, 48)}…` : singleLine
}

function isFileRecord(v: unknown): v is Record<string, WorkspaceFile> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  return Object.values(v).every(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as WorkspaceFile).path === 'string' &&
      typeof (item as WorkspaceFile).content === 'string',
  )
}

function isPlanArray(v: unknown): v is AgentPlanStep[] {
  if (!Array.isArray(v)) return false
  return v.every(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as AgentPlanStep).title === 'string' &&
      ((item as AgentPlanStep).status === 'pending' ||
        (item as AgentPlanStep).status === 'in_progress' ||
        (item as AgentPlanStep).status === 'done'),
  )
}

export function readSessions(
  userId: number | undefined,
  fallbackTurns: Turn[],
  defaultMode: PlaygroundMode,
): { sessions: PlaygroundSession[]; activeId: string } {
  if (userId === undefined) {
    const initial = createSession(defaultMode, fallbackTurns)
    return { sessions: [initial], activeId: initial.id }
  }
  try {
    const raw = JSON.parse(sessionStorage.getItem(sessionsKey(userId)) ?? 'null') as unknown
    if (Array.isArray(raw) && raw.length > 0) {
      const valid: PlaygroundSession[] = raw
        .filter((s): s is PlaygroundSession => typeof s === 'object' && s !== null && typeof (s as PlaygroundSession).id === 'string' && Array.isArray((s as PlaygroundSession).turns))
        .slice(0, MAX_SESSIONS)
        .map((s) => ({
          id: s.id,
          title: typeof s.title === 'string' ? s.title : deriveSessionTitle(s.turns),
          mode: s.mode === 'agent' ? 'agent' : 'chat',
          turns: s.turns.map((t) => (t.streaming ? { ...t, streaming: false } : t)),
          files: isFileRecord(s.files) ? s.files : {},
          plan: isPlanArray(s.plan) ? s.plan : [],
          updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
        }))
      if (valid.length > 0) {
        const storedActive = sessionStorage.getItem(activeKey(userId))
        const activeId = valid.some((s) => s.id === storedActive) ? storedActive! : valid[0].id
        return { sessions: valid, activeId }
      }
    }
  } catch {
    // 忽略损坏的会话快照，回退新建
  }
  const initial = createSession(defaultMode, fallbackTurns)
  return { sessions: [initial], activeId: initial.id }
}

export function writeSessions(userId: number, sessions: PlaygroundSession[], activeId: string): void {
  try {
    const trimmed = sessions.slice(0, MAX_SESSIONS)
    const active = sessions.find(session => session.id === activeId)
    if (active && !trimmed.includes(active)) trimmed[trimmed.length - 1] = active
    const serialized = JSON.stringify(trimmed)
    if (serialized.length <= MAX_SESSIONS_CHARS) {
      sessionStorage.setItem(sessionsKey(userId), serialized)
    } else {
      // 超出配额时只保留当前会话，确保工作区文件不丢
      const onlyActive = trimmed.filter((s) => s.id === activeId)
      const activeJson = JSON.stringify(onlyActive)
      if (activeJson.length <= MAX_SESSIONS_CHARS) {
        sessionStorage.setItem(sessionsKey(userId), activeJson)
      }
    }
    sessionStorage.setItem(activeKey(userId), activeId)
  } catch {
    // 存储配额受限时静默降级
  }
}
