import { useEffect, useRef, useState } from "react"
import { Result, useAtomSet, useAtomValue } from "@effect-atom/atom-react"
import type { ApplicationPage } from "@magnitudedev/client-common"
import { selectedChat, useAgentClient } from "@magnitudedev/client-common"
import { CaretDownIcon, CaretRightIcon, DotsThreeIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react"
import { ConfirmDialog } from "../confirm-dialog"
import { ChatRow } from "./chat-row"
import { NewProjectDialog } from "./new-project-dialog"
import { CHAT_TITLE_MAX_LENGTH } from "./rename"
import { projectOfChat, removeProject, renameProject, startChatInProject, useCollapsedProjects, useProjects } from "./projects"

const PAGE = 30

/** The sidebar's Projects section: a way to make a project, and one collapsible row per project, listing the chats that belong to it. */
export function ProjectsSection({ navigate, onNavigate }: { navigate: (page: ApplicationPage) => void; onNavigate?: () => void }) {
  const projects = useProjects()
  const [creating, setCreating] = useState(false)
  return (
    <div className="chat-list">
      <div className="chat-list-row">
        <span className="chat-list-title">Projects</span>
        <button type="button" aria-label="New project" className="chat-list-more" onClick={() => setCreating(true)}>
          <PlusIcon weight="bold" />
        </button>
      </div>
      {projects.map((project) => (
        <ProjectRow key={project.id} project={project} navigate={navigate} onNavigate={onNavigate} />
      ))}
      <NewProjectDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(project) => {
          startChatInProject(project.id)
          navigate("chat")
          onNavigate?.()
        }}
      />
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
  const chats = Result.isSuccess(listed) ? listed.value.chats.filter((chat) => projectOfChat(chat.id)?.id === project.id) : []
  return (
    <div className="chat-list-row" data-menu={menu}>
      {editing !== null ? (
        <input
          autoFocus
          aria-label="Project name"
          maxLength={CHAT_TITLE_MAX_LENGTH}
          className="chat-list-rename"
          value={editing}
          onChange={(event) => setEditing(event.target.value)}
          onBlur={() => save(project.id, editing)}
          onKeyDown={(event) => {
            if (event.key === "Enter") save(project.id, editing)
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
          {isCollapsed ? <CaretRightIcon aria-hidden="true" /> : <CaretDownIcon aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
        </button>
      )}
      {editing === null && (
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
      )}
      {!isCollapsed && editing === null && chats.map((chat) => (
        <ChatRow
          key={chat.id}
          chat={chat}
          current={selected === chat.id}
          open={() => {
            select(chat.id)
            navigate("chat")
            onNavigate?.()
          }}
        />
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

/** Keeps the typed name, unless it was left blank. */
function save(id: string, name: string): void {
  if (name.trim().length > 0) renameProject(id, name)
}
