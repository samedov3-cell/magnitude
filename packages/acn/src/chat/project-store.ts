import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

export type ProjectState = { projects: { id: string; name: string; path: string }[]; chats: Record<string, string> }

const emptyState = (): ProjectState => ({ projects: [], chats: {} })

const isProject = (value: unknown): value is { id: string; name: string; path: string } => {
  if (typeof value !== "object" || value === null) return false
  const project = value as Record<string, unknown>
  return typeof project.id === "string" && typeof project.name === "string" && typeof project.path === "string"
}

const parseState = (text: string): ProjectState | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const state = parsed as Record<string, unknown>
  if (!Array.isArray(state.projects) || !state.projects.every(isProject)) return undefined
  if (typeof state.chats !== "object" || state.chats === null || Array.isArray(state.chats)) return undefined
  const chats: Record<string, string> = {}
  for (const [chatId, projectId] of Object.entries(state.chats)) {
    if (typeof projectId !== "string") return undefined
    chats[chatId] = projectId
  }
  return { projects: state.projects, chats }
}

const opened = new Map<string, ChatProjects>()

/** The projects kept in a data folder: one instance, so the chat that asks and the route that answers share it. */
export const chatProjectsIn = (dataDir: string): ChatProjects => {
  const file = join(dataDir, "projects.json")
  const projects = opened.get(file) ?? new ChatProjects(file)
  opened.set(file, projects)
  return projects
}

export class ChatProjects {
  private readonly pending = new Map<string, (allow: boolean) => void>()

  constructor(private readonly file: string) {}

  async load(): Promise<ProjectState> {
    let text: string
    try {
      text = await readFile(this.file, "utf8")
    } catch {
      return emptyState()
    }
    return parseState(text) ?? emptyState()
  }

  async save(state: ProjectState): Promise<void> {
    if (!Array.isArray(state?.projects) || !state.projects.every(isProject)) {
      throw new Error("Invalid state: projects must be an array of objects with string id, name and path.")
    }
    const chats = state.chats
    if (typeof chats !== "object" || chats === null || Array.isArray(chats)) {
      throw new Error("Invalid state: chats must be an object mapping chat id to project id.")
    }
    for (const [chatId, projectId] of Object.entries(chats)) {
      if (typeof projectId !== "string") {
        throw new Error(`Invalid state: chats["${chatId}"] must be a string project id.`)
      }
    }
    const temp = `${this.file}.${process.pid}.tmp`
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(temp, JSON.stringify({ projects: state.projects, chats }, null, 2), "utf8")
    await rename(temp, this.file)
  }

  async rootOf(chatId: string): Promise<string | undefined> {
    return (await this.projectOf(chatId))?.path
  }

  async projectOf(chatId: string): Promise<{ id: string; name: string; path: string } | undefined> {
    const state = await this.load()
    const projectId = state.chats[chatId]
    if (projectId === undefined) return undefined
    return state.projects.find((project) => project.id === projectId)
  }

  ask(id: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const onAbort = () => settle(false)
      const settle = (allow: boolean) => {
        signal?.removeEventListener("abort", onAbort)
        this.pending.delete(id)
        resolve(allow)
      }
      this.pending.set(id, settle)
      if (signal?.aborted) {
        settle(false)
        return
      }
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  answer(id: string, allow: boolean): boolean {
    const settle = this.pending.get(id)
    if (!settle) return false
    settle(allow)
    return true
  }
}
