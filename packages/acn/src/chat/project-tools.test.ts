import { mkdir, mkdtemp, readFile as readFileRaw, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { editBlock, runTool, toolBlock } from "./project-tools"

const fresh = async () => await realpath(await mkdtemp(join(tmpdir(), "magnitude-project-tools-")))

const collect = (ask: (id: string) => Promise<boolean>) => {
  const shown: string[] = []
  const asked: string[] = []
  return {
    shown,
    asked,
    hooks: {
      show: (text: string) => {
        shown.push(text)
      },
      ask: async (id: string) => {
        asked.push(id)
        return await ask(id)
      },
    },
  }
}

describe("project tools", () => {
  it("writes the file and shows a magnitude-edit block when the user accepts", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "one\ntwo\n")
    const { shown, asked, hooks } = collect(async () => true)
    const result = await runTool(root, "edit_file", JSON.stringify({ path: "notes.txt", old_text: "two", new_text: "deux" }), hooks)
    expect(result).toBe("Changed notes.txt.")
    expect(await readFileRaw(join(root, "notes.txt"), "utf8")).toBe("one\ndeux\n")
    expect(shown).toHaveLength(2)
    expect(shown[0]).toContain("```magnitude-edit")
    expect(shown[1]).toContain("notes.txt · changed")
    expect(shown[1]).toContain(`"answers":"${asked[0]}"`)
    expect(asked).toHaveLength(1)
  })

  it("leaves the file untouched when the user declines", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "one\ntwo\n")
    const { shown, asked, hooks } = collect(async () => false)
    const result = await runTool(root, "edit_file", JSON.stringify({ path: "notes.txt", old_text: "two", new_text: "deux" }), hooks)
    expect(result).toBe("The user declined this change.")
    expect(await readFileRaw(join(root, "notes.txt"), "utf8")).toBe("one\ntwo\n")
    expect(shown).toHaveLength(2)
    expect(shown[0]).toContain("```magnitude-edit")
    expect(shown[1]).toContain("notes.txt · not changed")
    expect(shown[1]).toContain(`"answers":"${asked[0]}"`)
  })

  it("refuses to read a file outside the project root", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "magnitude-project-tools-")))
    const root = join(base, "project")
    await mkdir(root, { recursive: true })
    await writeFile(join(base, "secret.txt"), "TOP-SECRET-CONTENT")
    const { shown, hooks } = collect(async () => true)
    const result = await runTool(root, "read_file", JSON.stringify({ path: "../secret.txt" }), hooks)
    expect(result.startsWith("Error:")).toBe(true)
    expect(result).not.toContain("TOP-SECRET-CONTENT")
    expect(shown.join("\n")).not.toContain("TOP-SECRET-CONTENT")
  })

  it("keeps backticks inside the edit block from breaking it", () => {
    const block = editBlock({ id: "abc", path: "src/a.ts", diff: ["-const s = `x`", "+const s = `y`"] })
    const fences = block.split("\n").filter((line) => line === "```")
    expect(fences).toHaveLength(1)
    const match = block.match(/```magnitude-edit\n([\s\S]*?)\n```/)
    expect(match).not.toBe(null)
    const parsed = JSON.parse(match![1]) as { id: string; path: string; diff: string[] }
    expect(parsed.id).toBe("abc")
    expect(parsed.path).toBe("src/a.ts")
    expect(parsed.diff).toEqual(["-const s = `x`", "+const s = `y`"])
    expect(match![1]).not.toContain("`")
  })

  it("wraps a tool step in a magnitude-tool block", () => {
    const step = { tool: "read_file", detail: "src/a.ts · lines 1–40", ok: true }
    const block = toolBlock(step)
    expect(block.startsWith("\n\n```magnitude-tool\n")).toBe(true)
    expect(block.endsWith("\n```\n\n")).toBe(true)
    const match = block.match(/```magnitude-tool\n([\s\S]*?)\n```/)
    expect(match).not.toBe(null)
    expect(JSON.parse(match![1])).toEqual(step)
  })

  it("reports errors instead of throwing", async () => {
    const root = await fresh()
    const { hooks } = collect(async () => true)
    const unknown = await runTool(root, "nope", "{}", hooks)
    expect(unknown.startsWith("Error:")).toBe(true)
    expect(unknown).toContain("unknown tool")
    const broken = await runTool(root, "read_file", "{not json", hooks)
    expect(broken.startsWith("Error:")).toBe(true)
    expect(broken).toContain("not valid JSON")
    const notObject = await runTool(root, "read_file", "[]", hooks)
    expect(notObject.startsWith("Error:")).toBe(true)
    expect(notObject).toContain("JSON object")
  })
})
