import { HttpServerRequest, HttpServerResponse } from "@effect/platform"
import * as HttpLayerRouter from "@effect/platform/HttpLayerRouter"
import { Effect } from "effect"
import { ACN_INSTANCE_ID } from "../identity"
import type { RemoteAccessApi } from "../remote-access"
import type { ChatProjects, ProjectState } from "./project-store"

/**
 * The app's projects, and the user's answers to changes the model asks to make. They decide which
 * folders the model reaches, so only this computer's own app, which knows the instance's identity, may call them.
 */
export const installChatProjectRoutes = (router: HttpLayerRouter.HttpRouter, remote: RemoteAccessApi, projects: ChatProjects) =>
  Effect.gen(function* () {
    const guarded = <E, R>(handle: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if ((yield* remote.access(request)) !== "Local" || request.headers["x-magnitude-acn-id"] !== ACN_INSTANCE_ID) {
          return HttpServerResponse.empty({ status: 403 })
        }
        return yield* handle(request)
      }).pipe(Effect.catchAll(() => Effect.succeed(HttpServerResponse.empty({ status: 400 }))))

    yield* router.add("GET", "/projects", guarded(() =>
      Effect.map(Effect.promise(() => projects.load()), (state) => HttpServerResponse.unsafeJson(state))))
    yield* router.add("PUT", "/projects", guarded((request) => Effect.gen(function* () {
      const state = (yield* request.json) as ProjectState
      yield* Effect.tryPromise(() => projects.save(state))
      return HttpServerResponse.empty({ status: 204 })
    })))
    yield* router.add("POST", "/projects/edits", guarded((request) => Effect.gen(function* () {
      const { id, allow } = (yield* request.json) as { readonly id?: unknown; readonly allow?: unknown }
      const answered = typeof id === "string" && projects.answer(id, allow === true)
      return HttpServerResponse.empty({ status: answered ? 204 : 410 })
    })))
  })
