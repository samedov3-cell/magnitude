import { mkdtemp, mkdir, readFile as readFileRaw, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { applyEdit, listFiles, prepareEdit, ProjectFileError, readFile, resolveInside, searchFiles } from "./project-files"

const fresh = async () => await realpath(await mkdtemp(join(tmpdir(), "magnitude-project-files-")))

describe("project files", () => {
  it("rejects a path that escapes the root with ..", async () => {
    const root = await fresh()
    await expect(resolveInside(root, "../outside.txt")).rejects.toBeInstanceOf(ProjectFileError)
    await expect(resolveInside(root, "src/../../outside.txt")).rejects.toThrow("outside the project root")
  })

  it("rejects an absolute path outside the root", async () => {
    const root = await fresh()
    const outside = join(await fresh(), "outside.txt")
    await expect(resolveInside(root, outside)).rejects.toBeInstanceOf(ProjectFileError)
    await expect(resolveInside(root, outside)).rejects.toThrow("outside the project root")
  })

  it("rejects a symlink that points outside the root", async () => {
    const root = await fresh()
    const external = await fresh()
    await writeFile(join(external, "notes.txt"), "secret notes")
    await symlink(external, join(root, "link"), "junction")
    await expect(resolveInside(root, "link")).rejects.toBeInstanceOf(ProjectFileError)
    await expect(resolveInside(root, "link/notes.txt")).rejects.toBeInstanceOf(ProjectFileError)
    await expect(listFiles(root, "link")).rejects.toBeInstanceOf(ProjectFileError)
    expect(await searchFiles(root, "secret notes")).toBe("No matches.")
  })

  it("numbers the lines it reads and says where to continue", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "alpha\nbeta\ngamma\n")
    expect(await readFile(root, "notes.txt")).toBe("1\talpha\n2\tbeta\n3\tgamma")
    expect(await readFile(root, "notes.txt", 1, 2)).toBe("1\talpha\n2\tbeta\n… file has 3 lines, read on from line 3")
    expect(await readFile(root, "notes.txt", 2, 2)).toBe("2\tbeta\n… file has 3 lines, read on from line 3")
  })

  it("refuses to read a binary file as text", async () => {
    const root = await fresh()
    await writeFile(join(root, "blob.bin"), Buffer.from("al\u0000pha"))
    await expect(readFile(root, "blob.bin")).rejects.toThrow("binary")
  })

  it("keeps CRLF line endings on disk", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "one\r\ntwo\r\n")
    const edit = await prepareEdit(root, "notes.txt", "two", "deux")
    await applyEdit(root, edit)
    expect(await readFileRaw(join(root, "notes.txt"), "utf8")).toBe("one\r\ndeux\r\n")
  })

  it("fails when the text to replace matches more than once", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "two\nthree\ntwo\n")
    await expect(prepareEdit(root, "notes.txt", "two", "four")).rejects.toThrow(/Found 2 matches/)
  })

  it("creates a new file with an empty oldText and refuses when the file exists", async () => {
    const root = await fresh()
    const edit = await prepareEdit(root, "notes.txt", "", "hello")
    expect(edit.before).toBe(null)
    expect(edit.after).toBe("hello")
    await applyEdit(root, edit)
    expect(await readFileRaw(join(root, "notes.txt"), "utf8")).toBe("hello")
    await expect(prepareEdit(root, "notes.txt", "", "again")).rejects.toThrow("already exists")
  })

  it("refuses to apply an edit when the file changed on disk", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "one")
    const edit = await prepareEdit(root, "notes.txt", "one", "two")
    await writeFile(join(root, "notes.txt"), "changed")
    await expect(applyEdit(root, edit)).rejects.toThrow("changed since you read it")
  })

  it("creates the missing folders when applying an edit", async () => {
    const root = await fresh()
    const edit = await prepareEdit(root, "src/deep/notes.txt", "", "hello")
    await applyEdit(root, edit)
    expect(await readFileRaw(join(root, "src/deep/notes.txt"), "utf8")).toBe("hello")
  })

  it("lists directories with a trailing slash and skips node_modules", async () => {
    const root = await fresh()
    await mkdir(join(root, "src"))
    await writeFile(join(root, "src/notes.txt"), "hi")
    await writeFile(join(root, "readme.md"), "hi")
    await mkdir(join(root, "node_modules"))
    await writeFile(join(root, "node_modules/pkg.txt"), "hi")
    expect((await listFiles(root, ".")).split("\n")).toEqual(["src/", "readme.md"])
  })

  it("caps the listing at 300 lines", async () => {
    const root = await fresh()
    for (let index = 0; index < 320; index++) {
      await writeFile(join(root, `file-${String(index).padStart(3, "0")}.txt`), "hi")
    }
    const lines = (await listFiles(root, ".")).split("\n")
    expect(lines).toHaveLength(301)
    expect(lines.slice(0, 300)).toHaveLength(300)
    expect(lines[300]).toBe("… 20 more")
  })

  it("finds matches by file name and by text", async () => {
    const root = await fresh()
    await mkdir(join(root, "src"))
    await writeFile(join(root, "src/notes.txt"), "first line\nfind me here\n")
    expect(await searchFiles(root, "find me")).toBe("src/notes.txt:2: find me here")
    expect(await searchFiles(root, "notes")).toBe(`src/notes.txt:1: file name matches "notes"`)
  })

  it("says No matches. when nothing matches", async () => {
    const root = await fresh()
    await writeFile(join(root, "notes.txt"), "first line\n")
    expect(await searchFiles(root, "nothing here")).toBe("No matches.")
  })

  it("skips node_modules and binary files", async () => {
    const root = await fresh()
    await mkdir(join(root, "node_modules"))
    await writeFile(join(root, "node_modules/hidden.txt"), "needle inside")
    await writeFile(join(root, "blob.bin"), Buffer.from("needle\u0000more"))
    expect(await searchFiles(root, "needle")).toBe("No matches.")
  })
})
