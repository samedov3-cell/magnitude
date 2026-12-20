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

export type SpeechResult =
  | { readonly state: "pending" }
  | { readonly state: "done"; readonly answer: SpeechAnswer }
  | { readonly state: "failed"; readonly error: string }

type Job = {
  state: SpeechResult
  readonly timer: ReturnType<typeof setTimeout>
}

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
 * One speech worker process, kept warm between requests. Concurrent requests share the single
 * process; each request has its own timeout and is settled independently.
 */
export class Transcriber {
  private readonly idleMs: number
  private readonly timeoutMs: number
  private child: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined
  private readonly waiting = new Map<number, Waiting>()
  private readonly jobs = new Map<string, Job>()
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
    return this.run(audio, hint, draft)
  }

  later(audio: Uint8Array, hint?: string): string {
    const id = crypto.randomUUID()
    const timer = setTimeout(() => {
      this.jobs.delete(id)
    }, 120_000)
    timer.unref()
    const job: Job = { state: { state: "pending" }, timer }
    this.jobs.set(id, job)
    void this.transcribe(audio, hint).then(
      (answer) => { job.state = { state: "done", answer } },
      (error: unknown) => { job.state = { state: "failed", error: error instanceof SpeechError ? error.message : "Speech recognition failed." } }
    )
    return id
  }

  result(id: string): SpeechResult | undefined {
    const job = this.jobs.get(id)
    if (job === undefined) return undefined
    if (job.state.state === "pending") return { state: "pending" }
    this.jobs.delete(id)
    clearTimeout(job.timer)
    return job.state
  }

  /**
   * Starts the worker while nobody is talking yet, so the model is loaded by the time the first
   * request arrives. A start failure is swallowed here: `transcribe` reports it to the user.
   */
  warm(): Promise<void> {
    return this.warmUp()
  }

  close(): void {
    this.stop(new SpeechError("Speech worker was closed."))
    this.clearJobs()
  }

  private clearJobs(): void {
    for (const job of this.jobs.values()) clearTimeout(job.timer)
    this.jobs.clear()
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
      const child = await this.ensureStarted(command)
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
      await this.ensureStarted(command)
      this.armIdle()
    } catch {
      // The next transcribe will hit the same problem and tell the user about it.
    }
  }

  private ensureStarted(command: readonly string[]): Promise<ChildProcessWithoutNullStreams> {
    if (this.child !== undefined) return Promise.resolve(this.child)
    if (this.starting !== undefined) return this.starting
    const promise = this.start(command)
    this.starting = promise
    promise.catch(() => {
      if (this.starting === promise) this.starting = undefined
    })
    return promise
  }

  private start(command: readonly string[]): Promise<ChildProcessWithoutNullStreams> {
    const promise = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      const forget = () => {
        if (this.starting === promise) this.starting = undefined
      }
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
        this.child = undefined
        if (this.lines === lines) this.lines = undefined
        forget()
        const ready = this.ready
        this.ready = undefined
        if (ready !== undefined) {
          clearTimeout(ready.timer)
          ready.reject(new SpeechError("Speech worker stopped before it was ready."))
        }
        this.settleAll(new SpeechError("Speech worker stopped before it answered."))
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
    return promise
  }

  private ask(child: ChildProcessWithoutNullStreams, path: string, hint?: string, draft?: boolean): Promise<SpeechAnswer> {
    return new Promise<SpeechAnswer>((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.settle(id, new SpeechError(`Speech worker did not answer within ${this.timeoutMs} ms.`))
      }, this.timeoutMs)
      timer.unref()
      this.waiting.set(id, { id, resolve, reject, timer })
      this.disarmIdle()
      const request: Record<string, unknown> = { id, path }
      if (hint !== undefined) request.hint = hint
      if (draft === true) request.draft = true
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`)
      } catch {
        this.stop(new SpeechError("Speech worker could not be reached."))
        return
      }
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
    const id = message.id
    if (typeof id !== "number") return
    const waiting = this.waiting.get(id)
    if (waiting === undefined) return
    if (typeof message.error === "string") {
      this.settle(id, new SpeechError(message.error))
      return
    }
    if (typeof message.text !== "string") return
    this.settle(id, undefined, {
      text: message.text,
      language: typeof message.language === "string" ? message.language : null
    })
  }

  private settle(id: number, error?: SpeechError, answer?: SpeechAnswer): void {
    const waiting = this.waiting.get(id)
    if (waiting === undefined) return
    this.waiting.delete(id)
    clearTimeout(waiting.timer)
    if (error !== undefined) waiting.reject(error)
    else if (answer !== undefined) waiting.resolve(answer)
    this.armIdle()
  }

  private settleAll(error: SpeechError): void {
    for (const id of [...this.waiting.keys()]) {
      this.settle(id, error)
    }
  }

  private disarmIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private armIdle(): void {
    if (this.waiting.size > 0) return
    this.disarmIdle()
    const timer = setTimeout(() => {
      this.idleTimer = undefined
      this.stop(new SpeechError("Speech worker was idle."))
    }, this.idleMs)
    timer.unref()
    this.idleTimer = timer
  }

  private stop(error: SpeechError): void {
    this.disarmIdle()
    if (this.starting !== undefined) this.starting = undefined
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
    this.settleAll(error)
    this.disarmIdle()
  }
}
