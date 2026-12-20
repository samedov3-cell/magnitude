import { useEffect, useRef, useState } from "react"
import { Result, useAtomSet, useAtomValue } from "@effect-atom/atom-react"
import type { ApplicationPage, MainPage } from "@magnitudedev/client-common"
import { selectedChat, useAgentClient } from "@magnitudedev/client-common"
import { CircleNotchIcon } from "@phosphor-icons/react"
import { ChatRow } from "./chat-row"
import { ProjectsSection } from "./projects-sidebar"
import { useChatProjects, useProjects } from "./projects"
import { ChatListSkeleton } from "./skeletons"

const PAGE = 30

export type SidebarServiceState = "starting" | "ready" | "unavailable"

/** A chat's response in progress, from its start to its end: a spinner, named for assistive technology. */
function ChatInProgress() {
  return <CircleNotchIcon role="img" aria-label="In progress" className="size-3 motion-safe:animate-spin" />
}

/**
 * The Chat tab's status: while another page shows, and with it no list of chats, a spinner while any recent chat has a
 * response in progress; on Chat, each chat's row shows its own. It reads the chat list's first page, which ACN tells
 * of each response's start and end, so it follows them without a timer.
 */
export function ChatTabStatus({ page }: { page: MainPage }) {
  const client = useAgentClient()
  const listed = useAtomValue(client.Chat.ListChats({ offset: 0, limit: PAGE })).result
  return page !== "chat" && Result.isSuccess(listed) && listed.value.chats.some((chat) => chat.running) ? <ChatInProgress /> : null
}

/**
 * What the sidebar shows under its Chat tab: the recent chats while Chat is the page in the main area, Settings open
 * over it or not, and nothing while Models or Connections is.
 */
export function SidebarChats({ page, navigate, onNavigate, serviceState = "ready" }: {
  page: MainPage
  navigate?: (page: ApplicationPage) => void
  onNavigate?: () => void
  serviceState?: SidebarServiceState
}) {
  if (page !== "chat") return null
  if (serviceState === "starting") return <ChatListSkeleton />
  if (serviceState !== "ready" || !navigate) return null
  return <ChatList navigate={navigate} onNavigate={onNavigate} />
}

/** The recent chats, newest first, a page at a time, loading the next page as the list's end comes into view; the open chat is marked. */
export function ChatList({ navigate, onNavigate }: { navigate: (page: ApplicationPage) => void; onNavigate?: () => void }) {
  const [pages, setPages] = useState(1)
  return (
    <div className="chat-scroll min-h-0 flex-1 overflow-y-auto">
      <ProjectsSection navigate={navigate} onNavigate={onNavigate} />
      <div className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Chats</div>
      {Array.from({ length: pages }, (_, index) => (
        <ChatListPage key={index} offset={index * PAGE} last={index === pages - 1} more={() => setPages(pages + 1)} navigate={navigate} onNavigate={onNavigate} />
      ))}
    </div>
  )
}

function ChatListPage({ offset, last, more, navigate, onNavigate }: {
  offset: number
  last: boolean
  more: () => void
  navigate: (page: ApplicationPage) => void
  onNavigate: (() => void) | undefined
}) {
  const client = useAgentClient()
  const listed = useAtomValue(client.Chat.ListChats({ offset, limit: PAGE })).result
  const selected = useAtomValue(selectedChat)
  const projects = useProjects()
  const chatProjects = useChatProjects()
  const select = useAtomSet(selectedChat)
  const end = useRef<HTMLDivElement>(null)
  const hasMore = Result.isSuccess(listed) && listed.value.hasMore
  useEffect(() => {
    const node = end.current
    if (!last || !hasMore || node === null) return
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) more() })
    observer.observe(node)
    return () => observer.disconnect()
  }, [last, hasMore])
  if (Result.isInitial(listed)) return offset === 0 ? <ChatListSkeleton /> : <ChatListSkeleton rows={2} />
  if (Result.isFailure(listed)) return offset === 0 ? <p className="chat-list-empty">Couldn’t load chats.</p> : null
  if (!Result.isSuccess(listed)) return null
  const chats = listed.value.chats.filter((chat) => chatProjects[chat.id] === undefined)
  if (offset === 0 && chats.length === 0 && projects.length === 0) return <p className="chat-list-empty">No chats yet.</p>
  return <>
    {chats.map((chat) => (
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
    {last && hasMore && <div ref={end} aria-hidden="true" className="h-px" />}
  </>
}
