import { useState } from "react"
import { Option } from "effect"
import { FolderOpenIcon } from "@phosphor-icons/react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { FolderPicker, choosePath, useNativeOpenPath } from "../folder-picker"
import { createProject, type Project } from "./projects"

/** The folder's own name: the last segment of its path. */
const folderName = (path: string) => path.split(/[\\/]/).filter(segment => segment.length > 0).pop() ?? path

/** Names a project after the folder it lives in, when no name was typed. */
export function NewProjectDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (project: Project) => void }) {
  const native = useNativeOpenPath()
  const [name, setName] = useState("")
  const [path, setPath] = useState<Option.Option<string>>(Option.none())
  const [browsing, setBrowsing] = useState(false)
  const chosen = Option.getOrElse(path, () => "")
  const ready = name.trim().length > 0 && Option.isSome(path)
  const reset = () => {
    setName("")
    setPath(Option.none())
    setBrowsing(false)
  }
  const create = () => {
    if (!ready || Option.isNone(path)) return
    const project = createProject(name.trim(), path.value)
    onCreated(project)
    onOpenChange(false)
    reset()
  }
  return <>
    <Dialog open={open} onOpenChange={next => {
      if (!next) reset()
      onOpenChange(next)
    }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>Projects group chats around a folder on the computer running Magnitude.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Input aria-label="Project name" placeholder="Project name" value={name} onChange={event => setName(event.target.value)} />
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate-500" aria-label="Project folder">{Option.isSome(path) ? path.value : "No folder chosen"}</span>
            <Button variant="outline" size="sm" onClick={choosePath(native, { title: "Choose a project folder", defaultPath: Option.none() }, chosenPath => {
              setPath(Option.some(chosenPath))
              setName(current => current.trim() ? current : folderName(chosenPath))
            }, () => setBrowsing(true))}><FolderOpenIcon aria-hidden="true" className="size-4" />Choose folder…</Button>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => {
            reset()
            onOpenChange(false)
          }}>Cancel</Button>
          <Button disabled={!ready} onClick={create}>Create project</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <FolderPicker open={browsing} onOpenChange={setBrowsing} initialPath={path} title="Choose a project folder" description="Folders on the computer running Magnitude." confirmLabel="Use this folder" onChoose={chosenPath => {
      setPath(Option.some(chosenPath))
      setName(current => current.trim() ? current : folderName(chosenPath))
    }} />
  </>
}
