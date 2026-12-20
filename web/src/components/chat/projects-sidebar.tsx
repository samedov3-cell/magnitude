import { useEffect, useRef, useState } from "react"
import { Result, useAtomSet, useAtomValue } from "@effect-atom/atom-react"
import type { ApplicationPage } from "@magnitudedev/client-common"
import { selectedChat, useAgentClient } from "@magnitudedev/client-common"
import { CaretDownIcon, CaretRightIcon, DotsThreeIcon, FolderOpenIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react"
import { ConfirmDialog } from "../confirm-dialog"
import { ChatRow } from "./chat-row"
import { NewProjectDialog } from "./new-project-dialog"
import { CHAT_TITLE_MAX_LENGTH } from "./rename"
import { removeProject, renameProject, startChatInProject, useChatProjects, useCollapsedProjects, useProjects } from "./projects"

const PAGE = 30

/** The sidebar's Projects section: a way to make a project, and one collapsible row per project, listing the chats that belong to it. */
export function ProjectsSection({ navigate, onNavigate }: { navigate: (page: ApplicationPage) => void; onNavigate?: () => void }) {
  const client = useAgentClient()
  const listed = useAtomValue(client.Chat.ListChats({ offset: 0, limit: PAGE })).result
  const projects = useProjects()
  const select = useAtomSet(selectedChat)
  const [creating, setCreating] = useState(false)
  if (!Result.isSuccess(listed)) return null
  return (
    <div className="shrink-0">
      <div className="flex items-center justify-between px-3 pb-1 pt-3">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Projects</span>
        <button type="button" aria-label="New project" className="rounded p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800" onClick={() => setCreating(true)}>
          <PlusIcon weight="bold" />
        </button>
      </div>
      {projects.map((project) => (
        <ProjectRow key={project.id} project={project} navigate={navigate} onNavigate={onNavigate} />
      ))}
      {creating && (
        <NewProjectDialog
          open={true}
          onOpenChange={setCreating}
          onCreated={(project) => {
            select(null)
            startChatInProject(project.id)
            navigate("chat")
            onNavigate?.()
          }}
        />
      )}
    </div>
  )
}

/** One project: its name, a disclosure over the chats it holds, and a menu to make a chat, rename it, or remove it. */
function ProjectRow({ project, navigate, onNavigate }: { project: { readonly id: string; readonly name: string }; navigate: (page: ApplicationPage) => void; onNavigate?: () => void }) {
  const client = useAgentClient()
  const listed = useAtomValue(client.Chat.ListChats({ offset: 0, limit: PAGE })).result
  const selected = useAtomValue(selectedChat)
  const select = useAtomSet(selectedChat)
  const { collapsed, toggle } = useCollapsedProjects()
  const chatProjects = useChatProjects()
  const [menu, setMenu] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(false)
    }
    document.addEventListener("mousedown", close)
    return () => document.removeEventListener("mousedown", close)
  }, [menu])
  const isCollapsed = collapsed[project.id] ?? false
  const chats = Result.isSuccess(listed) ? listed.value.chats.filter((chat) => chatProjects[chat.id] === project.id) : []
  const save = (name: string) => {
    if (name.trim().length > 0) renameProject(project.id, name)
    setEditing(null)
  }
  return (
    <div className="group">
      <div className="chat-list-row" data-menu={menu}>
        {editing !== null ? (
          <input
            autoFocus
            aria-label="Project name"
            maxLength={CHAT_TITLE_MAX_LENGTH}
            className="chat-list-rename"
            value={editing}
            onChange={(event) => setEditing(event.target.value)}
            onBlur={() => save(editing)}
            onKeyDown={(event) => {
              if (event.key === "Enter") save(editing)
              if (event.key === "Escape") setEditing(null)
            }}
          />
        ) : (
          <button
            type="button"
            className="chat-list-title"
            title={project.name}
            aria-expanded={!isCollapsed}
            aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${project.name}`}
            onClick={() => toggle(project.id)}
          >
            <FolderOpenIcon aria-hidden="true" className="size-4 shrink-0" />
            {isCollapsed ? <CaretRightIcon aria-hidden="true" /> : <CaretDownIcon aria-hidden="true" />}
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
          </button>
        )}
        {editing === null && (
          <>
            <button
              type="button"
              aria-label={`New chat in ${project.name}`}
              title={`New chat in ${project.name}`}
              className="rounded p-1 text-slate-500 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-800"
              onClick={() => { startChatInProject(project.id); select(null); navigate("chat"); onNavigate?.() }}
            >
              <PlusIcon />
            </button>
            <div className="relative" ref={menuRef}>
              <button type="button" aria-label={`Options for ${project.name}`} aria-expanded={menu} className="chat-list-more" onClick={() => setMenu(!menu)}>
                <DotsThreeIcon weight="bold" />
              </button>
              {menu && (
                <div role="menu" className="chat-list-menu">
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); startChatInProject(project.id); select(null); navigate("chat"); onNavigate?.() }}>
                    <PlusIcon /> New chat in {project.name}
                  </button>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); setEditing(project.name) }}>
                    <PencilSimpleIcon /> Rename
                  </button>
                  <button type="button" role="menuitem" className="chat-list-danger" onClick={() => { setMenu(false); setConfirming(true) }}>
                    <TrashIcon /> Remove project
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {!isCollapsed && editing === null && chats.map((chat) => (
        <div key={chat.id} className="pl-8">
          <ChatRow
            chat={chat}
            current={selected === chat.id}
            open={() => {
              select(chat.id)
              navigate("chat")
              onNavigate?.()
            }}
          />
        </div>
      ))}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Remove this project?"
        description={`“${project.name}” will be removed from Magnitude. Its chats and files stay on disk.`}
        confirmLabel="Remove project"
        destructive
        onConfirm={() => {
          removeProject(project.id)
          setConfirming(false)
        }}
      />
    </div>
  )
}
