import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { serviceUrl } from '../../lib/service-origin'

export type Project = { readonly id: string; readonly name: string; readonly path: string }

const PROJECTS_KEY = 'magnitude.projects'
const CHAT_PROJECTS_KEY = 'magnitude.chat-projects'
const COLLAPSED_KEY = 'magnitude.collapsed-projects'

type Listener = () => void

const listeners = new Set<Listener>()

function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notify(): void {
  for (const listener of listeners) listener()
}

function raw(key: string): string {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function readJSON<T>(key: string, fallback: T): T {
  try {
    const stored = localStorage.getItem(key)
    if (!stored) return fallback
    const parsed = JSON.parse(stored)
    return parsed === null || parsed === undefined ? fallback : (parsed as T)
  } catch {
    return fallback
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage unavailable — keep in-memory state only
  }
  notify()
}

function isProject(value: unknown): value is Project {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.path === 'string'
  )
}

let projectsSnapshot: readonly Project[] = []
let projectsRaw = ''

function getProjects(): readonly Project[] {
  const stored = raw(PROJECTS_KEY)
  if (stored !== projectsRaw) {
    projectsRaw = stored
    const parsed = readJSON<unknown>(PROJECTS_KEY, [])
    projectsSnapshot = Array.isArray(parsed) ? parsed.filter(isProject) : []
  }
  return projectsSnapshot
}

let chatProjectsSnapshot: Readonly<Record<string, string>> = {}
let chatProjectsRaw = ''

function getChatProjects(): Readonly<Record<string, string>> {
  const stored = raw(CHAT_PROJECTS_KEY)
  if (stored !== chatProjectsRaw) {
    chatProjectsRaw = stored
    const parsed = readJSON<unknown>(CHAT_PROJECTS_KEY, {})
    const next: Record<string, string> = {}
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      for (const [chatId, projectId] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof chatId === 'string' && typeof projectId === 'string') next[chatId] = projectId
      }
    }
    chatProjectsSnapshot = next
  }
  return chatProjectsSnapshot
}

let collapsedSnapshot: Readonly<Record<string, boolean>> = {}
let collapsedRaw = ''

function getCollapsed(): Readonly<Record<string, boolean>> {
  const stored = raw(COLLAPSED_KEY)
  if (stored !== collapsedRaw) {
    collapsedRaw = stored
    const parsed = readJSON<unknown>(COLLAPSED_KEY, {})
    const next: Record<string, boolean> = {}
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof id === 'string') next[id] = Boolean(value)
      }
    }
    collapsedSnapshot = next
  }
  return collapsedSnapshot
}

let fallbackId = 0

function newId(): string {
  const cryptoRef = typeof crypto !== 'undefined' ? crypto : undefined
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return cryptoRef.randomUUID()
  }
  fallbackId += 1
  return `project-${Date.now().toString(36)}-${fallbackId}`
}

/** The service's identity, which its project routes ask for; the app reads it from the service itself. */
export const serviceHeaders = async (): Promise<Record<string, string>> => {
  const health = (await (await fetch(serviceUrl('/health'))).json()) as { readonly id?: string }
  return { 'content-type': 'application/json', 'x-magnitude-acn-id': health.id ?? '' }
}

/** Tells the service the projects and their chats, so the model can work in a chat's folder. */
async function syncProjects(): Promise<void> {
  try {
    const body = JSON.stringify({ projects: getProjects(), chats: getChatProjects() })
    await fetch(serviceUrl('/projects'), { method: 'PUT', headers: await serviceHeaders(), body })
  } catch {
    // The service is starting or stopped: the next change, or the next message, tells it again.
  }
}

/** Answers a change the model asks to make; false when it no longer waits for an answer. */
export async function answerProjectEdit(id: string, allow: boolean): Promise<boolean> {
  try {
    const response = await fetch(serviceUrl('/projects/edits'), { method: 'POST', headers: await serviceHeaders(), body: JSON.stringify({ id, allow }) })
    return response.ok
  } catch {
    return false
  }
}

export function useProjects(): readonly Project[] {
  return useSyncExternalStore(subscribe, getProjects, getProjects)
}

export function projectOfChat(chatId: string | null | undefined): Project | null {
  if (!chatId) return null
  const projectId = getChatProjects()[chatId]
  if (!projectId) return null
  return getProjects().find(project => project.id === projectId) ?? null
}

export function useProjectOfChat(chatId: string | null | undefined): Project | null {
  return useSyncExternalStore(
    subscribe,
    () => projectOfChat(chatId),
    () => projectOfChat(chatId),
  )
}

export function createProject(name: string, path: string): Project {
  const project: Project = { id: newId(), name, path }
  writeJSON(PROJECTS_KEY, [...getProjects(), project])
  void syncProjects()
  return project
}

export function renameProject(id: string, name: string): void {
  writeJSON(
    PROJECTS_KEY,
    getProjects().map(project => (project.id === id ? { ...project, name } : project)),
  )
  void syncProjects()
}

export function removeProject(id: string): void {
  writeJSON(
    PROJECTS_KEY,
    getProjects().filter(project => project.id !== id),
  )
  void syncProjects()
}

/** Puts a chat in a project; resolves once the service knows, so a message sent after it is answered in the folder. */
export function assignChatToProject(chatId: string, projectId: string): Promise<void> {
  writeJSON(CHAT_PROJECTS_KEY, { ...getChatProjects(), [chatId]: projectId })
  return syncProjects()
}

/** Tells the service the projects again before a message, in case it restarted since. */
export const refreshServiceProjects = syncProjects

export function useCollapsedProjects(): {
  readonly collapsed: Readonly<Record<string, boolean>>
  readonly toggle: (id: string) => void
} {
  const collapsed = useSyncExternalStore(subscribe, getCollapsed, getCollapsed)
  const toggle = useCallback((id: string) => {
    const current = getCollapsed()
    writeJSON(COLLAPSED_KEY, { ...current, [id]: !current[id] })
  }, [])
  return useMemo(() => ({ collapsed, toggle }), [collapsed, toggle])
}

let newChatProjectId: string | null = null

function getNewChatProjectId(): string | null {
  return newChatProjectId
}

export function startChatInProject(projectId: string): void {
  newChatProjectId = projectId
  notify()
}

export function clearNewChatProject(): void {
  newChatProjectId = null
  notify()
}

export function useNewChatProject(): Project | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      const projectId = getNewChatProjectId()
      if (!projectId) return null
      return getProjects().find(project => project.id === projectId) ?? null
    },
    () => null,
  )
}

export function useChatProjects(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribe, getChatProjects, getChatProjects)
}
