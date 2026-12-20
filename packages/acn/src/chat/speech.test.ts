import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { readSpeechCommand, SpeechError, Transcriber } from "./speech"

/** A stand-in recognizer: plain Node, line protocol over stdin/stdout, no model, no network. */
const WORKER = [
  'const { createInterface } = require("node:readline")',
  'const { appendFileSync, writeFileSync } = require("node:fs")',
  "const marker = process.argv[2]",
  "const pathFile = process.argv[3]",
  'if (marker !== undefined) appendFileSync(marker, "start\\n")',
  'process.on("exit", () => { if (marker !== undefined) appendFileSync(marker, "exit\\n") })',
  "const lines = createInterface({ input: process.stdin })",
  'process.stdout.write(JSON.stringify({ ready: true }) + "\\n")',
  'lines.on("close", () => process.exit(0))',
  'lines.on("line", (line) => {',
  "  let request",
  "  try { request = JSON.parse(line) } catch { return }",
  "  const id = request.id",
  "  const hint = request.hint",
  '  if (pathFile !== undefined) writeFileSync(pathFile, String(request.path))',
  '  if (hint === "boom") { process.stdout.write(JSON.stringify({ id, error: "boom" }) + "\\n"); return }',
  '  if (hint === "die") { process.exit(1); return }',
  '  if (hint === "hang") { if (marker !== undefined) appendFileSync(marker, "hang\\n"); return }',
  '  if (hint === "slow") { setTimeout(() => { process.stdout.write(JSON.stringify({ id, text: "медленно", language: "ru" }) + "\\n") }, 400); return }',
  '  const text = typeof hint === "string" && hint !== "" ? hint : "привет мир"',
  '  const draftTag = request.draft === true ? "[draft]" : ""',
  '  process.stdout.write(JSON.stringify({ id, text: draftTag + text, language: "ru" }) + "\\n")',
  "})"
].join("\n")

let dir: string
let workerPath: string
let markerPath: string
let pathFilePath: string
const open: Transcriber[] = []

const worker = (options?: { readonly idleMs?: number; readonly timeoutMs?: number }): Transcriber => {
  const transcriber = new Transcriber(async () => [process.execPath, workerPath, markerPath, pathFilePath], options)
  open.push(transcriber)
  return transcriber
}

const markerLines = async (tag: string): Promise<number> => {
  try {
    const text = await readFile(markerPath, "utf8")
    return text.split("\n").filter((line) => line === tag).length
  } catch {
    return 0
  }
}

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for the speech worker")
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "magnitude-speech-test-"))
  workerPath = join(dir, "worker.js")
  await writeFile(workerPath, WORKER, "utf8")
})

beforeEach(async () => {
  markerPath = join(dir, `marker-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
  pathFilePath = `${markerPath}.path`
  await writeFile(markerPath, "", "utf8")
})

afterEach(async () => {
  for (const transcriber of open.splice(0)) transcriber.close()
  await rm(markerPath, { force: true })
  await rm(pathFilePath, { force: true })
})

afterAll(async () => {
  for (const transcriber of open.splice(0)) transcriber.close()
  await rm(dir, { recursive: true, force: true })
})

describe("speech", () => {
  it("returns Cyrillic text whole and unbroken", async () => {
    const answer = await worker().transcribe(new Uint8Array([1, 2, 3]))
    expect(answer.text).toBe("привет мир")
    expect(answer.language).toBe("ru")
  }, 10000)

  it("shares one process between two concurrent calls", async () => {
    const transcriber = worker()
    const [first, second] = await Promise.all([
      transcriber.transcribe(new Uint8Array([1])),
      transcriber.transcribe(new Uint8Array([2]))
    ])
    expect(first.text).toBe("привет мир")
    expect(second.text).toBe("привет мир")
    expect(await markerLines("start")).toBe(1)
  }, 10000)

  it("starts one process for warm() followed by transcribe()", async () => {
    const transcriber = worker()
    await transcriber.warm()
    expect(await markerLines("start")).toBe(1)
    const answer = await transcriber.transcribe(new Uint8Array([1]))
    expect(answer.text).toBe("привет мир")
    expect(await markerLines("start")).toBe(1)
  }, 10000)

  it("does not fail when warm() has no command", async () => {
    const empty = await mkdtemp(join(tmpdir(), "magnitude-speech-warm-"))
    try {
      await new Transcriber(() => readSpeechCommand(empty)).warm()
      expect(await markerLines("start")).toBe(0)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  }, 10000)

  it("rejects with a short SpeechError when the worker answers with an error", async () => {
    const error = await worker().transcribe(new Uint8Array([1]), "boom").then(
      () => undefined,
      (reason: unknown) => reason
    )
    expect(error).toBeInstanceOf(SpeechError)
    expect((error as SpeechError).message).toBe("boom")
    expect((error as SpeechError).message.length).toBeLessThan(200)
  }, 10000)

  it("reports a worker that died before answering and restarts it", async () => {
    const transcriber = worker()
    const error = await transcriber.transcribe(new Uint8Array([1]), "die").then(
      () => undefined,
      (reason: unknown) => reason
    )
    expect(error).toBeInstanceOf(SpeechError)
    expect(await markerLines("exit")).toBe(1)
    const answer = await transcriber.transcribe(new Uint8Array([1]))
    expect(answer.text).toBe("привет мир")
    expect(await markerLines("start")).toBe(2)
  }, 10000)

  it("closes the worker when idle and starts a new one on the next call", async () => {
    const transcriber = worker({ idleMs: 60 })
    expect((await transcriber.transcribe(new Uint8Array([1]))).text).toBe("привет мир")
    await waitFor(async () => (await markerLines("exit")) >= 1)
    expect(await markerLines("start")).toBe(1)
    expect((await transcriber.transcribe(new Uint8Array([1]))).text).toBe("привет мир")
    expect(await markerLines("start")).toBe(2)
  }, 10000)

  it("removes the temporary folder it handed to the worker", async () => {
    const before = await mkdtemp(join(tmpdir(), "magnitude-speech-"))
    await rm(before, { recursive: true, force: true })
    const answer = await worker().transcribe(new Uint8Array([1]))
    expect(answer.text).toBe("привет мир")
    const path = await readFile(pathFilePath, "utf8")
    expect(path.startsWith(tmpdir())).toBe(true)
    await expect(access(path)).rejects.toThrow()
    await expect(access(join(path, "audio"))).rejects.toThrow()
  }, 10000)

  it("is unavailable when speech.json is missing", async () => {
    const empty = await mkdtemp(join(tmpdir(), "magnitude-speech-empty-"))
    try {
      expect(await readSpeechCommand(empty)).toBeUndefined()
      expect(await new Transcriber(() => readSpeechCommand(empty)).available()).toBe(false)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  }, 10000)

  it("passes draft: true to the recognizer when draft is true", async () => {
    const answer = await worker().transcribe(new Uint8Array([1]), undefined, true)
    expect(answer.text).toBe("[draft]привет мир")
  }, 10000)

  it("does not include draft field when draft is not passed", async () => {
    const answer = await worker().transcribe(new Uint8Array([1]))
    expect(answer.text).toBe("привет мир")
  }, 10000)

  it("answers a draft sent after a slow final first", async () => {
    const transcriber = worker()
    const slow = transcriber.transcribe(new Uint8Array([1]), "slow")
    const draft = transcriber.transcribe(new Uint8Array([2]), undefined, true)
    expect((await draft).text).toBe("[draft]привет мир")
    expect((await slow).text).toBe("медленно")
  }, 10000)

  it("rejects only the request whose timer expired", async () => {
    const transcriber = worker({ timeoutMs: 200 })
    const hung = transcriber.transcribe(new Uint8Array([1]), "hang").then(
      () => undefined,
      (reason: unknown) => reason
    )
    await waitFor(async () => (await markerLines("hang")) >= 1)
    const answer = await transcriber.transcribe(new Uint8Array([2]))
    expect(answer.text).toBe("привет мир")
    expect(await hung).toBeInstanceOf(SpeechError)
    expect(await markerLines("exit")).toBe(0)
  }, 10000)

  it("rejects every waiting request when the worker exits", async () => {
    const transcriber = worker()
    const first = transcriber.transcribe(new Uint8Array([1]), "hang").then(
      () => undefined,
      (reason: unknown) => reason
    )
    const second = transcriber.transcribe(new Uint8Array([2]), "hang").then(
      () => undefined,
      (reason: unknown) => reason
    )
    await waitFor(async () => (await markerLines("hang")) >= 2)
    const killer = transcriber.transcribe(new Uint8Array([3]), "die").then(
      () => undefined,
      (reason: unknown) => reason
    )
    expect(await first).toBeInstanceOf(SpeechError)
    expect(await second).toBeInstanceOf(SpeechError)
    expect(await killer).toBeInstanceOf(SpeechError)
    expect(await markerLines("exit")).toBe(1)
  }, 10000)

  it("later returns an id immediately, result is pending then done then undefined", async () => {
    const transcriber = worker()
    const id = transcriber.later(new Uint8Array([1]))
    expect(typeof id).toBe("string")
    expect(id.length).toBeGreaterThan(0)
    expect(transcriber.result(id)).toEqual({ state: "pending" })
    let seen: ReturnType<Transcriber["result"]> | undefined
    await waitFor(async () => {
      const result = transcriber.result(id)
      if (result === undefined || result.state === "pending") return false
      seen = result
      return true
    })
    expect(seen).toEqual({ state: "done", answer: { text: "привет мир", language: "ru" } })
    expect(transcriber.result(id)).toBeUndefined()
  }, 10000)

  it("later reports a recognizer failure as failed", async () => {
    const transcriber = worker()
    const id = transcriber.later(new Uint8Array([1]), "boom")
    let seen: ReturnType<Transcriber["result"]> | undefined
    await waitFor(async () => {
      const result = transcriber.result(id)
      if (result === undefined || result.state === "pending") return false
      seen = result
      return true
    })
    expect(seen).toEqual({ state: "failed", error: "boom" })
  }, 10000)
})
