import { useEffect, useRef, useState } from "react"
import { useAtomSet, useAtomValue } from "@effect-atom/atom-react"
import { Option } from "effect"
import { selectedChat, useAgentClient } from "@magnitudedev/client-common"
import type { ChatSummary } from "@magnitudedev/sdk"
import { CircleNotchIcon, DotsThreeIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react"
import { ConfirmDialog } from "../confirm-dialog"
import { CHAT_TITLE_MAX_LENGTH, renameOf } from "./rename"

/** The recent chats, newest first, a page at a time, loading the next page as the list's end comes into view; the open chat is marked. */
export function ChatRow({ chat, current, open }: { chat: ChatSummary; current: boolean; open: () => void }) {
  const client = useAgentClient()
  const rename = useAtomSet(client.Chat.RenameChat)
  const remove = useAtomSet(client.Chat.RemoveChat)
  const select = useAtomSet(selectedChat)
  const selected = useAtomValue(selectedChat)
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
  const save = (title: string) => {
    Option.map(renameOf({ chatId: chat.id, from: chat.title }, title), rename)
    setEditing(null)
  }
  return (
    <div className="chat-list-row" data-current={current} data-menu={menu}>
      {editing !== null ? (
        <input
          autoFocus
          aria-label="Chat name"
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
        <button type="button" className="chat-list-title" title={chat.title} onClick={open} aria-current={current ? "page" : undefined}>
          <span className="min-w-0 flex-1 truncate">{chat.title}</span>
          <span className="chat-list-status">{chat.running && <ChatInProgress />}</span>
        </button>
      )}
      {editing === null && (
        <div className="relative" ref={menuRef}>
          <button type="button" aria-label={`Options for ${chat.title}`} aria-expanded={menu} className="chat-list-more" onClick={() => setMenu(!menu)}>
            <DotsThreeIcon weight="bold" />
          </button>
          {menu && (
            <div role="menu" className="chat-list-menu">
              <button type="button" role="menuitem" onClick={() => { setMenu(false); setEditing(chat.title) }}>
                <PencilSimpleIcon /> Rename
              </button>
              <button type="button" role="menuitem" className="chat-list-danger" onClick={() => { setMenu(false); setConfirming(true) }}>
                <TrashIcon /> Delete
              </button>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Delete this chat?"
        description={`“${chat.title}” and its messages will be deleted.`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          remove({ chatId: chat.id })
          if (selected === chat.id) select(null)
          setConfirming(false)
        }}
      />
    </div>
  )
}

/** A chat's response in progress, from its start to its end: a spinner, named for assistive technology. */
function ChatInProgress() {
  return <CircleNotchIcon role="img" aria-label="In progress" className="size-3 motion-safe:animate-spin" />
}
