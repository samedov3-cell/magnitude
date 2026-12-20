import { lstat, mkdir, readdir, readFile as readFileBytes, realpath, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "dist", "build"])
const MAX_LIST_LINES = 300
const MAX_SEARCH_LINES = 60
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_READ_LINES = 600
const MAX_MATCH_TEXT = 200

export class ProjectFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProjectFileError"
  }
}

const toRelative = (root: string, target: string) => relative(root, target).split(sep).join("/")

const isInside = (root: string, candidate: string) => {
  const rel = relative(root, candidate)
  if (rel === "") return true
  if (isAbsolute(rel)) return false
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../")
}

const outsideMessage = (path: string) =>
  `Path "${path}" is outside the project root. Use a path relative to the project root, without ".." segments.`

const realpathChecked = async (root: string, candidate: string, path: string): Promise<string> => {
  const missing: string[] = []
  let current = candidate
  let resolved: string | undefined
  while (resolved === undefined) {
    try {
      resolved = join(await realpath(current), ...missing.reverse())
      break
    } catch {
      const parent = dirname(current)
      if (parent === current) break
      missing.push(basename(current))
      current = parent
    }
  }
  if (resolved === undefined) throw new ProjectFileError(`Path "${path}" does not exist inside the project root.`)
  if (!isInside(root, resolved)) throw new ProjectFileError(outsideMessage(path))
  return resolved
}

export async function resolveInside(root: string, path: string): Promise<string> {
  const resolvedRoot = await realpath(root)
  const trimmed = path.trim()
  if (trimmed === "" || trimmed === ".") return resolvedRoot
  if (isAbsolute(trimmed)) {
    const candidate = resolve(trimmed)
    if (!isInside(resolvedRoot, candidate)) throw new ProjectFileError(outsideMessage(path))
    return await realpathChecked(resolvedRoot, candidate, path)
  }
  const segments = trimmed.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== ".")
  if (segments.includes("..")) throw new ProjectFileError(outsideMessage(path))
  const candidate = resolve(resolvedRoot, ...segments)
  return await realpathChecked(resolvedRoot, candidate, path)
}

export async function listFiles(root: string, path: string): Promise<string> {
  const resolvedRoot = await realpath(root)
  const target = await resolveInside(root, path)
  const info = await stat(target).catch(() => undefined)
  if (!info) throw new ProjectFileError(`Path "${path}" does not exist inside the project root.`)
  if (!info.isDirectory()) return toRelative(resolvedRoot, target)
  const entries = await readdir(target, { withFileTypes: true })
  const directories: string[] = []
  const files: string[] = []
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const entryInfo = await stat(join(target, entry.name)).catch(() => undefined)
    if (entryInfo?.isDirectory()) directories.push(`${entry.name}/`)
    else if (entryInfo?.isFile()) files.push(entry.name)
  }
  directories.sort((a, b) => a.localeCompare(b))
  files.sort((a, b) => a.localeCompare(b))
  const all = [...directories, ...files]
  if (all.length <= MAX_LIST_LINES) return all.join("\n")
  return [...all.slice(0, MAX_LIST_LINES), `… ${all.length - MAX_LIST_LINES} more`].join("\n")
}

const isBinary = (buffer: Buffer) => buffer.includes(0)

const truncate = (text: string) => text.length > MAX_MATCH_TEXT ? `${text.slice(0, MAX_MATCH_TEXT)}…` : text

export async function searchFiles(root: string, query: string): Promise<string> {
  const resolvedRoot = await realpath(root)
  const needle = query.toLowerCase()
  const lines: string[] = []
  const walk = async (directory: string, prefix: string) => {
    if (lines.length >= MAX_SEARCH_LINES) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (lines.length >= MAX_SEARCH_LINES) return
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(directory, entry.name)
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(full, rel)
        continue
      }
      if (!entry.isFile()) continue
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.size > MAX_SEARCH_FILE_BYTES) continue
      const buffer = await readFileBytes(full).catch(() => undefined)
      if (!buffer || isBinary(buffer)) continue
      if (entry.name.toLowerCase().includes(needle)) {
        lines.push(`${rel}:1: file name matches "${query}"`)
        continue
      }
      const fileLines = buffer.toString("utf8").split("\n")
      for (let index = 0; index < fileLines.length; index++) {
        const text = fileLines[index].replace(/\r$/, "")
        if (!text.toLowerCase().includes(needle)) continue
        lines.push(`${rel}:${index + 1}: ${truncate(text.trim())}`)
        if (lines.length >= MAX_SEARCH_LINES) return
      }
    }
  }
  await walk(resolvedRoot, "")
  return lines.length === 0 ? "No matches." : lines.join("\n")
}

export async function readFile(root: string, path: string, from?: number, to?: number): Promise<string> {
  const target = await resolveInside(root, path)
  const info = await stat(target).catch(() => undefined)
  if (!info?.isFile()) throw new ProjectFileError(`Path "${path}" is not a file inside the project root.`)
  const buffer = await readFileBytes(target)
  if (isBinary(buffer)) throw new ProjectFileError(`File "${path}" is binary and cannot be read as text.`)
  const lines = buffer.toString("utf8").split("\n").map((line) => line.replace(/\r$/, ""))
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  const total = lines.length
  const start = Math.max(1, Math.floor(from ?? 1))
  const requested = to === undefined ? start + MAX_READ_LINES - 1 : Math.floor(to)
  const end = Math.min(total, Math.max(start, Math.min(requested, start + MAX_READ_LINES - 1)))
  const numbered: string[] = []
  for (let index = start - 1; index < end; index++) numbered.push(`${index + 1}\t${lines[index]}`)
  if (end < total) numbered.push(`… file has ${total} lines, read on from line ${end + 1}`)
  return numbered.join("\n")
}

export interface ProjectEdit {
  path: string
  before: string | null
  after: string
}

const countOccurrences = (text: string, needle: string) => {
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count++
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

export async function prepareEdit(root: string, path: string, oldText: string, newText: string): Promise<ProjectEdit> {
  const resolvedRoot = await realpath(root)
  const target = await resolveInside(root, path)
  const rel = toRelative(resolvedRoot, target)
  const exists = (await stat(target).catch(() => undefined)) !== undefined
  if (oldText === "") {
    if (exists) {
      throw new ProjectFileError(`File "${rel}" already exists. Read it first, then replace a unique piece of its text.`)
    }
    return { path: rel, before: null, after: newText }
  }
  if (!exists) throw new ProjectFileError(`File "${rel}" does not exist inside the project root.`)
  const buffer = await readFileBytes(target)
  if (isBinary(buffer)) throw new ProjectFileError(`File "${rel}" is binary and cannot be edited as text.`)
  const raw = buffer.toString("utf8")
  const normalized = raw.replace(/\r\n/g, "\n")
  const needle = oldText.replace(/\r\n/g, "\n")
  const count = countOccurrences(normalized, needle)
  if (count === 0) {
    throw new ProjectFileError(`Found 0 matches for the text to replace in "${rel}". Read the file and copy the exact text.`)
  }
  if (count > 1) {
    throw new ProjectFileError(`Found ${count} matches for the text to replace in "${rel}". Include more surrounding text so it is unique.`)
  }
  const start = normalized.indexOf(needle)
  const after = normalized.slice(0, start) + newText.replace(/\r\n/g, "\n") + normalized.slice(start + needle.length)
  return { path: rel, before: raw, after: raw.includes("\r\n") ? after.replace(/\n/g, "\r\n") : after }
}

export async function applyEdit(root: string, edit: ProjectEdit): Promise<void> {
  const target = await resolveInside(root, edit.path)
  const exists = (await stat(target).catch(() => undefined)) !== undefined
  if (edit.before === null) {
    if (exists) {
      throw new ProjectFileError(`File "${edit.path}" was created since you read it. Read it again before editing.`)
    }
  } else {
    if (!exists) {
      throw new ProjectFileError(`File "${edit.path}" was deleted since you read it. Read it again before editing.`)
    }
    const buffer = await readFileBytes(target)
    const current = buffer.toString("utf8").replace(/\r\n/g, "\n")
    if (current !== edit.before.replace(/\r\n/g, "\n")) {
      throw new ProjectFileError(`File "${edit.path}" changed since you read it. Read it again before editing.`)
    }
  }
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, edit.after, "utf8")
}

export { lstat }
