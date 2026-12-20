import { HttpServerRequest, HttpServerResponse } from "@effect/platform"
import * as HttpLayerRouter from "@effect/platform/HttpLayerRouter"
import { Effect } from "effect"
import { ACN_INSTANCE_ID } from "../identity"
import type { RemoteAccessApi } from "../remote-access"
import { SpeechError, type Transcriber } from "./speech"

const MAX_AUDIO_BYTES = 25 * 1024 * 1024

/**
 * The app's microphone. Speech runs on this computer, so only this computer's own app, which knows
 * the instance's identity, may ask for it.
 */
export const installSpeechRoutes = (router: HttpLayerRouter.HttpRouter, remote: RemoteAccessApi, transcriber: Transcriber) =>
  Effect.gen(function* () {
    const guarded = <E, R>(handle: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if ((yield* remote.access(request)) !== "Local" || request.headers["x-magnitude-acn-id"] !== ACN_INSTANCE_ID) {
          return HttpServerResponse.empty({ status: 403 })
        }
        return yield* handle(request)
      }).pipe(Effect.catchAll(() => Effect.succeed(HttpServerResponse.empty({ status: 400 }))))

    yield* router.add("GET", "/speech", guarded(() =>
      Effect.map(Effect.promise(() => transcriber.available()), (available) => HttpServerResponse.unsafeJson({ available }))))
    yield* router.add("POST", "/speech", guarded((request) => Effect.gen(function* () {
      const url = new URL(request.url, "http://localhost")
      const asked = url.searchParams.get("hint")
      const hint = asked !== null && asked.trim() !== "" ? asked : undefined
      const draftParam = url.searchParams.get("draft")
      const draft = draftParam === "1" ? true : undefined
      const laterParam = url.searchParams.get("later")
      const buffer = yield* request.arrayBuffer
      if (buffer.byteLength === 0) return HttpServerResponse.empty({ status: 400 })
      if (buffer.byteLength > MAX_AUDIO_BYTES) return HttpServerResponse.empty({ status: 413 })
      if (laterParam === "1") {
        const id = transcriber.later(new Uint8Array(buffer), hint)
        return HttpServerResponse.unsafeJson({ id }, { status: 202 })
      }
      return yield* Effect.match(
        Effect.tryPromise({
          try: () => transcriber.transcribe(new Uint8Array(buffer), hint, draft),
          catch: (error) => error instanceof SpeechError ? error.message : "Speech recognition failed."
        }),
        {
          onSuccess: (answer) => HttpServerResponse.unsafeJson({ text: answer.text, language: answer.language }),
          onFailure: (error) => HttpServerResponse.unsafeJson({ error }, { status: 502 })
        })
    })))
    yield* router.add("POST", "/speech/warm", guarded(() => {
      void transcriber.warm()
      return Effect.succeed(HttpServerResponse.empty({ status: 204 }))
    }))
    yield* router.add("GET", "/speech/result", guarded((request) => Effect.sync(() => {
      const id = new URL(request.url, "http://localhost").searchParams.get("id")
      const result = id === null ? undefined : transcriber.result(id)
      if (result === undefined) return HttpServerResponse.empty({ status: 404 })
      if (result.state === "pending") return HttpServerResponse.unsafeJson({ pending: true }, { status: 202 })
      if (result.state === "failed") return HttpServerResponse.unsafeJson({ error: result.error }, { status: 502 })
      return HttpServerResponse.unsafeJson({ text: result.answer.text, language: result.answer.language })
    })))
  })
