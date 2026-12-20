import { Effect, Option, Schema, Stream } from "effect"
import * as Native from "@magnitudedev/icn-protocol/schemas"
import { type ChatInference, InferenceFailed } from "./inference"
import { PROJECT_TOOLS, projectPrompt, runTool } from "./project-tools"

/** Requests one response may make: the last offers no tools, so the model answers in words. */
const MAX_TURNS = 16

export interface OpenProject {
  readonly root: string
  readonly name: string
  /** Resolves to the user's answer to one change, or to false once the signal aborts. */
  readonly ask: (id: string, signal: AbortSignal) => Promise<boolean>
}

type ToolCall = { id: string; name: string; arguments: string }

const textChunk = (like: Native.ChatCompletionChunk, text: string): Native.ChatCompletionChunk => ({
  ...like,
  progress: Option.none(),
  timings: Option.none(),
  usage: Option.none(),
  choices: [{
    index: 0,
    finish_reason: Option.none(),
    delta: { content: Option.some(text), reasoning_content: Option.none(), role: Option.none(), tool_calls: Option.none() },
  }],
})

/** Joins a chunk's pieces of tool calls to the calls collected so far. */
const collect = (calls: Map<number, ToolCall>, pieces: ReadonlyArray<Native.ChunkToolCall>) => {
  for (const piece of pieces) {
    const call = calls.get(piece.index) ?? { id: "", name: "", arguments: "" }
    const called = Option.getOrUndefined(piece.function)
    call.id = Option.getOrElse(piece.id, () => call.id)
    if (called !== undefined) {
      call.name = Option.getOrElse(called.name, () => call.name)
      call.arguments += Option.getOrElse(called.arguments, () => "")
    }
    calls.set(piece.index, call)
  }
}

/** Yields what `work` shows as it is shown, then returns its result. */
async function* whileShowing<A>(work: (show: (text: string) => void) => Promise<A>): AsyncGenerator<string, A> {
  const shown: string[] = []
  let wake = () => {}
  let done = false
  const result = work((text) => { shown.push(text); wake() }).finally(() => { done = true; wake() })
  // Its failure is thrown by the await below, not reported as unhandled while texts are read.
  result.catch(() => {})
  while (true) {
    const woken = new Promise<void>((resolve) => { wake = resolve })
    while (shown.length > 0) yield shown.shift()!
    if (done) return await result
    await woken
  }
}

/**
 * Generates a response that can use the project's files: each tool call the model makes is run here
 * and its result sent back, until the model answers. What a tool did is shown as text of the response.
 */
export const generateInProject =
  (generate: ChatInference["generate"], project: OpenProject) =>
  (request: Native.ChatCompletionRequest): Stream.Stream<Native.ChatCompletionChunk, InferenceFailed> =>
    Stream.unwrap(Effect.sync(() => {
      const controller = new AbortController()
      const stopped = Effect.async<void>((resume) => {
        if (controller.signal.aborted) return resume(Effect.void)
        controller.signal.addEventListener("abort", () => resume(Effect.void), { once: true })
      })
      const failure: { error?: InferenceFailed } = {}

      async function* respond(): AsyncGenerator<Native.ChatCompletionChunk> {
        const base = Schema.encodeSync(Native.ChatCompletionRequest)(request)
        const messages: unknown[] = base.messages.map((message, index) =>
          index === 0 && message.role === "system" && typeof message.content === "string"
            ? { ...message, content: `${message.content}\n\n${projectPrompt(project.name)}`.trim() }
            : message
        )
        for (let turn = 1; turn <= MAX_TURNS; turn++) {
          const asked = Schema.decodeUnknownSync(Native.ChatCompletionRequest)({
            ...base,
            messages,
            ...(turn < MAX_TURNS ? { tools: PROJECT_TOOLS } : {}),
          })
          const calls = new Map<number, ToolCall>()
          let text = ""
          let reasoning = ""
          let last: Native.ChatCompletionChunk | undefined
          const chunks = generate(asked).pipe(
            Stream.tapError((error) => Effect.sync(() => { failure.error = error })),
            Stream.interruptWhen(stopped),
          )
          for await (const chunk of Stream.toAsyncIterable(chunks)) {
            last = chunk
            const choice = chunk.choices.find((candidate) => candidate.index === 0)
            if (choice === undefined) {
              yield chunk
              continue
            }
            text += Option.getOrUndefined(choice.delta.content) ?? ""
            reasoning += Option.getOrElse(choice.delta.reasoning_content, () => "")
            if (Option.isSome(choice.delta.tool_calls)) collect(calls, choice.delta.tool_calls.value)
            else if (!Option.contains(choice.finish_reason, "tool_calls")) yield chunk
          }
          if (calls.size === 0 || last === undefined || controller.signal.aborted) return
          messages.push({
            role: "assistant",
            content: text.length > 0 ? text : null,
            ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
            tool_calls: [...calls.values()].map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          })
          for (const call of calls.values()) {
            if (controller.signal.aborted) return
            const work = whileShowing((show) =>
              runTool(project.root, call.name, call.arguments, { show, ask: (id) => project.ask(id, controller.signal) }))
            let step = await work.next()
            while (!step.done) {
              yield textChunk(last, step.value)
              step = await work.next()
            }
            messages.push({ role: "tool", tool_call_id: call.id, content: step.value })
          }
          if (controller.signal.aborted) return
        }
      }

      // Closing an async iterator waits for its step in progress, so a stop first ends what that step awaits.
      const response = respond()
      const stoppable: AsyncIterable<Native.ChatCompletionChunk> = {
        [Symbol.asyncIterator]: () => ({
          next: () => response.next(),
          return: () => {
            controller.abort()
            return response.return(undefined)
          },
        }),
      }
      return Stream.fromAsyncIterable(stoppable, (cause) =>
        failure.error ?? new InferenceFailed({ error: { _tag: "unreachable", message: String(cause) } }))
    }))
