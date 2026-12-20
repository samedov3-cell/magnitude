import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Either, Fiber, Option, Schema, Stream } from "effect"
import * as Native from "@magnitudedev/icn-protocol/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { InferenceFailed } from "./inference"
import { generateInProject } from "./project-generation"
import { ChatProjects } from "./project-store"

const chunk = (delta: object, finish?: string) =>
  Schema.decodeUnknownSync(Native.ChatCompletionChunk)({
    id: "x", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
  })
const call = (name: string, args: object) => {
  const text = JSON.stringify(args)
  const half = Math.floor(text.length / 2)
  return [
    chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: text.slice(0, half) } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: text.slice(half) } }] }),
    chunk({}, "tool_calls"),
  ]
}
const answer = (text: string) => [chunk({ content: text }), chunk({}, "stop")]
const request = Schema.decodeUnknownSync(Native.ChatCompletionRequest)({
  model: "m", messages: [{ role: "system", content: "Be kind." }, { role: "user", content: "hi" }],
})

describe("generateInProject", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "project-generation-"))
    await writeFile(join(root, "a.txt"), "port = 8123\n")
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const scripted = (...turns: Native.ChatCompletionChunk[][]) => {
    const asked: any[] = []
    const projects = new ChatProjects(join(root, "state.json"))
    const stream = generateInProject((sent) => {
      asked.push(Schema.encodeSync(Native.ChatCompletionRequest)(sent))
      return Stream.fromIterable(turns[asked.length - 1]!)
    }, { root, name: "Demo", ask: (id, signal) => projects.ask(id, signal) })(request)
    return { asked, projects, stream }
  }
  const textOf = (part: Native.ChatCompletionChunk) => Option.getOrElse(part.choices[0]!.delta.content, () => "") ?? ""
  const editId = (text: string) => /"id":"([^"]+)"/.exec(text)?.[1]
  const edit = { path: "a.txt", old_text: "8123", new_text: "8200" }

  it("runs a tool call that arrives in pieces and answers from its result", async () => {
    const { asked, stream } = scripted(call("read_file", { path: "a.txt" }), answer("It is 8123."))
    const parts = [...await Effect.runPromise(Stream.runCollect(stream))]
    const text = parts.map(textOf).join("")
    expect(text).toContain("```magnitude-tool")
    expect(text).toContain("It is 8123.")
    expect(parts.some((part) => Option.isSome(part.choices[0]!.delta.tool_calls))).toBe(false)
    expect(parts.flatMap((part) => Option.toArray(part.choices[0]!.finish_reason))).toEqual(["stop"])
    expect(asked[0].messages[0].content).toMatch(/^Be kind\.\n\n.*Demo/s)
    expect(asked[0].tools.length).toBe(4)
    expect(asked[1].messages.at(-2).tool_calls[0].function).toEqual({ name: "read_file", arguments: '{"path":"a.txt"}' })
    expect(asked[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1", content: "1\tport = 8123" })
  })

  it.each([[true, "port = 8200\n", "Changed a.txt."], [false, "port = 8123\n", "declined"]])(
    "shows a change before it is answered, and follows the answer %s", async (allow, saved, result) => {
      const { asked, projects, stream } = scripted(call("edit_file", edit), answer("Done."))
      await Effect.runPromise(Stream.runForEach(stream, (part) => Effect.sync(() => {
        const id = editId(textOf(part))
        if (id === undefined) return
        expect(textOf(part)).toContain("port = 8200")
        // The stream has shown the change while the file is untouched and the answer is awaited.
        setTimeout(async () => {
          expect(await readFile(join(root, "a.txt"), "utf8")).toBe("port = 8123\n")
          expect(projects.answer(id, allow)).toBe(true)
        }, 20)
      })))
      expect(await readFile(join(root, "a.txt"), "utf8")).toBe(saved)
      expect(asked[1].messages.at(-1).content).toContain(result)
    })

  it("withdraws an unanswered change when the response is stopped", async () => {
    const { projects, stream } = scripted(call("edit_file", edit), answer("Done."))
    let id: string | undefined
    await Effect.runPromise(Effect.gen(function* () {
      const running = yield* Effect.fork(Stream.runForEach(stream, (part) => Effect.sync(() => { id ??= editId(textOf(part)) })))
      while (id === undefined) yield* Effect.sleep("5 millis")
      yield* Fiber.interrupt(running).pipe(Effect.timeout("2 seconds"))
    }))
    expect(projects.answer(id!, true)).toBe(false)
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("port = 8123\n")
  })

  it("stops at once while the model is still answering", async () => {
    const stream = generateInProject(() => Stream.never, { root, name: "Demo", ask: async () => false })(request)
    await Effect.runPromise(Effect.gen(function* () {
      const running = yield* Effect.fork(Stream.runDrain(stream))
      yield* Effect.sleep("30 millis")
      yield* Fiber.interrupt(running).pipe(Effect.timeout("2 seconds"))
    }))
  })

  it("fails as the inference service did", async () => {
    const error = new InferenceFailed({ error: { _tag: "unreachable", message: "gone" } })
    const stream = generateInProject(() => Stream.fail(error), { root, name: "Demo", ask: async () => false })(request)
    const ended = await Effect.runPromise(Effect.either(Stream.runDrain(stream)))
    expect(Either.isLeft(ended) && ended.left).toBe(error)
  })
})
