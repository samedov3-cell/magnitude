import { createContext, useContext, useState } from "react"
import {
  CheckIcon, FileTextIcon, FolderIcon, MagnifyingGlassIcon, PencilSimpleIcon, WarningIcon, XIcon, type Icon,
} from "@phosphor-icons/react"
import { Button } from "../ui/button"
import { answerProjectEdit } from "./projects"

// What the model did in the project's folder, shown within its response (see the service's chat/project-tools.ts).

/** The response a step is shown in: its text so far, and whether it is still running. */
export const StepsResponse = createContext<{ readonly content: string; readonly running: boolean }>({ content: "", running: false })

const parsed = (code: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(code)
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

const TOOLS: Record<string, { readonly icon: Icon; readonly label: string }> = {
  list_files: { icon: FolderIcon, label: "Looked in" },
  search_files: { icon: MagnifyingGlassIcon, label: "Searched for" },
  read_file: { icon: FileTextIcon, label: "Read" },
  edit_file: { icon: PencilSimpleIcon, label: "Edit" },
}

function ToolStep({ step }: { step: Record<string, unknown> }) {
  const known = TOOLS[String(step.tool)] ?? { icon: FileTextIcon, label: String(step.tool) }
  const Shown = step.ok === false ? WarningIcon : known.icon
  return <div data-testid="project-step" className={`my-1.5 flex items-center gap-2 text-[13px] leading-5 ${step.ok === false ? "text-orange-700 dark:text-orange-300" : "text-slate-600 dark:text-slate-300"}`}>
    <Shown aria-hidden="true" className="size-4 shrink-0 opacity-70" />
    <span className="min-w-0 truncate" title={String(step.detail)}>{known.label} {step.detail === "." ? "the project folder" : String(step.detail)}</span>
  </div>
}

const lineColor = (line: string) =>
  line.startsWith("+") ? "bg-green-500/15" : line.startsWith("-") ? "bg-red-500/15" : ""

function EditStep({ edit }: { edit: Record<string, unknown> }) {
  const { content, running } = useContext(StepsResponse)
  const [state, setState] = useState<"asking" | "sending" | "sent" | "failed">("asking")
  const id = String(edit.id)
  const answered = content.includes(`"answers":"${id}"`)
  const answer = (allow: boolean) => {
    setState("sending")
    answerProjectEdit(id, allow).then((taken) => setState(taken ? "sent" : "failed"))
  }
  const diff = Array.isArray(edit.diff) ? edit.diff.map(String) : []
  return <div data-testid="project-edit" className="my-3 overflow-hidden rounded-[10px] border border-slate-200 dark:border-slate-700">
    <div className="flex items-center gap-2 px-3 py-2 text-[13px] font-medium">
      <PencilSimpleIcon aria-hidden="true" className="size-4 shrink-0 opacity-70" />
      <span className="min-w-0 truncate" title={String(edit.path)}>{String(edit.path)}</span>
    </div>
    <div className="max-h-96 overflow-auto bg-slate-50 py-1.5 font-mono text-xs leading-5 dark:bg-slate-900">
      <div className="w-max min-w-full">
        {diff.map((line, index) => <div key={index} className={`whitespace-pre px-3 ${lineColor(line)}`}>{line || " "}</div>)}
      </div>
    </div>
    {!answered && running && <div className="flex min-h-12 items-center justify-end gap-2 px-3 py-2">
      {state === "failed" && <span role="alert" className="mr-auto text-xs text-red-600 dark:text-red-400">This change is no longer waiting for an answer.</span>}
      {state !== "failed" && <>
        <Button variant="outline" size="sm" disabled={state !== "asking"} onClick={() => answer(false)}><XIcon aria-hidden="true" />Don’t change</Button>
        <Button size="sm" disabled={state !== "asking"} onClick={() => answer(true)}><CheckIcon aria-hidden="true" />Allow</Button>
      </>}
    </div>}
  </div>
}

/** The step a code block of a response holds, or null for an ordinary code block. */
export const projectStep = (language: string, code: string) => {
  if (language !== "magnitude-tool" && language !== "magnitude-edit") return null
  const value = parsed(code)
  // A block still arriving is not whole JSON yet.
  if (value === null) return <span />
  return language === "magnitude-tool" ? <ToolStep step={value} /> : <EditStep edit={value} />
}
