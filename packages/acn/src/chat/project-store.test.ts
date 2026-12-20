import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ChatProjects } from "./project-store"

const fresh = async () => join(await mkdtemp(join(tmpdir(), "magnitude-project-store-")), "state.json")

describe("project store", () => {
  it("loads an empty state when the file is missing", async () => {
    expect(await new ChatProjects(await fresh()).load()).toEqual({ projects: [], chats: {} })
  })

  it("loads an empty state when the file is broken", async () => {
    const file = await fresh()
    await writeFile(file, "not json")
    expect(await new ChatProjects(file).load()).toEqual({ projects: [], chats: {} })
  })

  it("saves and restores projects and the chat map", async () => {
    const file = await fresh()
    const store = new ChatProjects(file)
    await store.save({
      projects: [{ id: "p1", name: "One", path: "/tmp/one" }, { id: "p2", name: "Two", path: "/tmp/two" }],
      chats: { "c1": "p1" },
    })
    expect(await store.load()).toEqual({
      projects: [{ id: "p1", name: "One", path: "/tmp/one" }, { id: "p2", name: "Two", path: "/tmp/two" }],
      chats: { "c1": "p1" },
    })
    expect(await store.rootOf("c1")).toBe("/tmp/one")
    expect(await store.projectOf("c1")).toEqual({ id: "p1", name: "One", path: "/tmp/one" })
    expect(await store.rootOf("nope")).toBe(undefined)
    expect(await store.projectOf("nope")).toBe(undefined)
  })

  it("rejects an invalid state shape", async () => {
    const store = new ChatProjects(await fresh())
    await expect(store.save({ projects: "nope", chats: {} } as never)).rejects.toThrow("Invalid state")
    await expect(store.save({ projects: [], chats: { "c1": 7 } as never })).rejects.toThrow("Invalid state")
  })

  it("answers a pending ask", async () => {
    const store = new ChatProjects(await fresh())
    const allowed = store.ask("a")
    expect(store.answer("a", true)).toBe(true)
    expect(await allowed).toBe(true)
    const denied = store.ask("b")
    expect(store.answer("b", false)).toBe(true)
    expect(await denied).toBe(false)
  })

  it("ignores a second answer for the same ask", async () => {
    const store = new ChatProjects(await fresh())
    const pending = store.ask("a")
    expect(store.answer("a", true)).toBe(true)
    expect(store.answer("a", false)).toBe(false)
    expect(await pending).toBe(true)
  })

  it("forgets the ask when the signal aborts", async () => {
    const store = new ChatProjects(await fresh())
    const controller = new AbortController()
    const pending = store.ask("a", controller.signal)
    controller.abort()
    expect(await pending).toBe(false)
    expect(store.answer("a", true)).toBe(false)
  })
})
