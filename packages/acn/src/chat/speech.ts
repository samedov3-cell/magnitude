import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { createInterface, type Interface } from "node:readline"

/** A failure the user can read: one short line, never a stack trace. */
export class SpeechError extends Error {
  constructor(message: string) {
    super(message.replace(/\s+/g, " ").trim())
    this.name = "SpeechError"
  }
}

/** The worker command in `<dataDir>/speech.json`, or undefined when there is none to run. */
export async function readSpeechCommand(dataDir: string): Promise<string[] | undefined> {
  let text: string
  try {
    text = await readFile(join(dataDir, "speech.json"), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const command = (parsed as Record<string, unknown>).command
  if (!Array.isArray(command)) return undefined
  const parts = command.filter((part): part is string => typeof part === "string" && part.trim() !== "")
  return parts.length === 0 ? undefined : parts
}

export type SpeechAnswer = { readonly text: string; readonly language: string | null }

type Waiting = {
  readonly id: number
  readonly resolve: (answer: SpeechAnswer) => void
  readonly reject: (error: SpeechError) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type Ready = {
  readonly resolve: () => void
  readonly reject: (error: SpeechError) => void
  readonly timer: ReturnType<typeof setTimeout>
}


/**
 * One speech worker process, kept warm between requests. Calls are queued, so concurrent
 * requests share the single process instead of starting several.
 */
export class Transcriber {
  private readonly idleMs: number
  private readonly timeoutMs: number
  private queue: Promise<unknown> = Promise.resolve()
  private child: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private waiting: Waiting | undefined
  private ready: Ready | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private nextId = 0

  constructor(
    private readonly command: () => Promise<string[] | undefined>,
    options?: { readonly idleMs?: number; readonly timeoutMs?: number }
  ) {
    this.idleMs = options?.idleMs ?? 600_000
    this.timeoutMs = options?.timeoutMs ?? 120_000
  }

  async available(): Promise<boolean> {
    try {
      return (await this.command()) !== undefined
    } catch {
      return false
    }
  }

  transcribe(audio: Uint8Array, hint?: string, draft?: boolean): Promise<SpeechAnswer> {
    const run = () => this.run(audio, hint, draft)
    const answer = this.queue.then(run, run)
    this.queue = answer.then(() => undefined, () => undefined)
    return answer
  }

  /**
   * Starts the worker while nobody is talking yet, so the model is loaded by the time the first
   * request arrives. Queued like `transcribe`, so it never competes with a real request. A start
   * failure is swallowed here: `transcribe` reports it to the user.
   */
  warm(): Promise<void> {
    const run = () => this.warmUp()
    const warmed = this.queue.then(run, run)
    this.queue = warmed.then(() => undefined, () => undefined)
    return warmed
  }

  close(): void {
    this.stop(new SpeechError("Speech worker was closed."))
  }

  private async run(audio: Uint8Array, hint?: string, draft?: boolean): Promise<SpeechAnswer> {
    const command = await this.command()
    if (command === undefined || command.length === 0) {
      throw new SpeechError("Speech recognition is not configured.")
    }
    const dir = await mkdtemp(join(tmpdir(), "magnitude-speech-"))
    try {
      const file = join(dir, "audio")
      await writeFile(file, audio)
      const child = this.child ?? (await this.start(command))
      return await this.ask(child, file, hint, draft)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  private async warmUp(): Promise<void> {
    try {
      const command = await this.command()
      if (command === undefined || command.length === 0) return
      if (this.child !== undefined) return
      await this.start(command)
      this.armIdle()
    } catch {
      // The next transcribe will hit the same problem and tell the user about it.
    }
  }

  private start(command: readonly string[]): Promise<ChildProcessWithoutNullStreams> {
    return new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      const cwd = command[1] !== undefined && isAbsolute(command[1]) ? dirname(command[1]) : undefined
      const child = spawn(command[0] ?? "", command.slice(1), {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        cwd
      }) as unknown as ChildProcessWithoutNullStreams
      this.child = child
      child.stdin.on("error", () => undefined)
      const lines = createInterface({ input: child.stdout })
      this.lines = lines
      lines.on("line", (line) => this.onLine(line))
      const onDown = () => {
        if (this.child !== child) return
        if (this.child === child) this.child = undefined
        if (this.lines === lines) this.lines = undefined
        const ready = this.ready
        this.ready = undefined
        if (ready !== undefined) {
          clearTimeout(ready.timer)
          ready.reject(new SpeechError("Speech worker stopped before it was ready."))
        }
        this.settleWaiting(new SpeechError("Speech worker stopped before it answered."))
      }
      child.on("exit", onDown)
      child.on("error", onDown)
      const timer = setTimeout(() => {
        if (this.child !== child) return
        this.stop(new SpeechError(`Speech worker did not become ready within ${this.timeoutMs} ms.`))
      }, this.timeoutMs)
      timer.unref()
      this.ready = { resolve: () => resolve(child), reject, timer }
    })
  }

  private ask(child: ChildProcessWithoutNullStreams, path: string, hint?: string, draft?: boolean): Promise<SpeechAnswer> {
    return new Promise<SpeechAnswer>((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.stop(new SpeechError(`Speech worker did not answer within ${this.timeoutMs} ms.`))
      }, this.timeoutMs)
      timer.unref()
      this.waiting = { id, resolve, reject, timer }
      const request: Record<string, unknown> = { id, path }
      if (hint !== undefined) request.hint = hint
      if (draft === true) request.draft = true
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`)
      } catch {
        this.stop(new SpeechError("Speech worker could not be reached."))
        return
      }
      this.armIdle()
    })
  }

  private onLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (typeof parsed !== "object" || parsed === null) return
    const message = parsed as Record<string, unknown>
    const ready = this.ready
    if (ready !== undefined) {
      if (message.ready === true) {
        this.ready = undefined
        clearTimeout(ready.timer)
        ready.resolve()
      }
      return
    }
    const waiting = this.waiting
    if (waiting === undefined || message.id !== waiting.id) return
    if (typeof message.error === "string") {
      this.settleWaiting(new SpeechError(message.error))
      return
    }
    if (typeof message.text !== "string") return
    this.settleWaiting(undefined, {
      text: message.text,
      language: typeof message.language === "string" ? message.language : null
    })
  }

  private settleWaiting(error?: SpeechError, answer?: SpeechAnswer): void {
    const waiting = this.waiting
    this.waiting = undefined
    if (waiting === undefined) return
    clearTimeout(waiting.timer)
    if (error !== undefined) waiting.reject(error)
    else if (answer !== undefined) waiting.resolve(answer)
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    const timer = setTimeout(() => {
      this.idleTimer = undefined
      this.stop(new SpeechError("Speech worker was idle."))
    }, this.idleMs)
    timer.unref()
    this.idleTimer = timer
  }

  private stop(error: SpeechError): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    const ready = this.ready
    this.ready = undefined
    if (ready !== undefined) {
      clearTimeout(ready.timer)
      ready.reject(error)
    }
    const child = this.child
    const lines = this.lines
    this.child = undefined
    this.lines = undefined
    lines?.close()
    if (child !== undefined) {
      child.stdin.end()
      const killer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
      }, 250)
      killer.unref()
    }
    this.settleWaiting(error)
  }
}
