import { useCallback, useEffect, useRef, useState } from 'react'
import { CircleNotchIcon, MicrophoneIcon, StopIcon } from '@phosphor-icons/react'
import { Button } from '../ui/button'
import { serviceHeaders } from './projects'

/** The longest a single dictation may run before it is sent on its own. */
const MAX_RECORDING_MS = 300_000

type Phase = 'idle' | 'recording' | 'recognizing'

const formatElapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const errorName = (error: unknown): string =>
  typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : ''

/** Composer button that dictates a message with the service's speech recognition. */
export function MicrophoneButton({
  disabled,
  onText,
  notify,
}: {
  disabled: boolean
  onText: (text: string) => void
  notify: (text: string) => void
}): React.ReactElement | null {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [elapsed, setElapsed] = useState(0)

  const mounted = useRef(true)
  const busy = useRef(false)
  const cancelled = useRef(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const autoStopRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startedAt = useRef(0)
  const hintRef = useRef<string>((navigator.language ?? 'en').slice(0, 2).toLowerCase())

  const stopTracks = useCallback(() => {
    const stream = streamRef.current
    streamRef.current = null
    if (stream === null) return
    for (const track of stream.getTracks()) track.stop()
  }, [])

  const clearAutoStop = useCallback(() => {
    if (autoStopRef.current !== null) {
      clearTimeout(autoStopRef.current)
      autoStopRef.current = null
    }
  }, [])

  const finish = useCallback(
    async (recorder: MediaRecorder) => {
      const chunks = cancelled.current ? [] : chunksRef.current
      chunksRef.current = []
      stopTracks()
      clearAutoStop()
      if (cancelled.current) {
        cancelled.current = false
        busy.current = false
        if (mounted.current) {
          setElapsed(0)
          setPhase('idle')
        }
        return
      }
      setPhase('recognizing')
      try {
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
        const response = await fetch('/speech?hint=' + encodeURIComponent(hintRef.current), {
          method: 'POST',
          headers: { ...(await serviceHeaders()), 'content-type': blob.type },
          body: blob,
        })
        if (!response.ok) {
          const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined
          notify(body?.error ?? 'Dictation failed. Please try again.')
          return
        }
        const body = (await response.json().catch(() => ({}))) as { text?: string; language?: string }
        if (typeof body.language === 'string' && body.language.length > 0) hintRef.current = body.language
        const text = (body.text ?? '').trim()
        if (text.length === 0) notify('No speech was heard.')
        else onText(text)
      } catch {
        notify('Dictation failed. Please try again.')
      } finally {
        busy.current = false
        if (mounted.current) setPhase('idle')
      }
    },
    [clearAutoStop, notify, onText, stopTracks],
  )

  const stopRecording = useCallback(
    (send: boolean) => {
      const recorder = recorderRef.current
      if (recorder === null || recorder.state === 'inactive') return
      cancelled.current = !send
      recorder.stop()
    },
    [],
  )

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      })
      if (!mounted.current) {
        for (const track of stream.getTracks()) track.stop()
        busy.current = false
        return
      }
      streamRef.current = stream
      const recorder = new MediaRecorder(stream)
      recorderRef.current = recorder
      chunksRef.current = []
      cancelled.current = false
      recorder.ondataavailable = event => {
        if (event.data.size > 0) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        void finish(recorder)
      }
      recorder.start()
      void (async () => {
        try {
          await fetch('/speech/warm', { method: 'POST', headers: await serviceHeaders() })
        } catch {
          // Warming is best effort: the next request will report any real failure.
        }
      })()
      startedAt.current = Date.now()
      setElapsed(0)
      setPhase('recording')
      clearAutoStop()
      autoStopRef.current = setTimeout(() => stopRecording(true), MAX_RECORDING_MS)
    } catch (error) {
      busy.current = false
      stopTracks()
      const name = errorName(error)
      notify(
        name === 'NotAllowedError'
          ? 'Allow the microphone to dictate.'
          : name === 'NotFoundError'
            ? 'No microphone was found.'
            : 'Dictation failed. Please try again.',
      )
    }
  }, [clearAutoStop, finish, notify, stopRecording, stopTracks])

  useEffect(() => {
    mounted.current = true
    void (async () => {
      try {
        const response = await fetch('/speech', { headers: await serviceHeaders() })
        const body = response.ok ? ((await response.json().catch(() => undefined)) as { available?: boolean } | undefined) : undefined
        if (
          mounted.current &&
          response.ok &&
          body?.available === true &&
          navigator.mediaDevices?.getUserMedia !== undefined
        ) {
          setAvailable(true)
        }
      } catch {
        // The service has no speech recognition: no button.
      }
    })()
    return () => {
      mounted.current = false
      const recorder = recorderRef.current
      if (recorder !== null && recorder.state !== 'inactive') {
        cancelled.current = true
        recorder.stop()
      }
      stopTracks()
      clearAutoStop()
    }
  }, [clearAutoStop, stopTracks])

  useEffect(() => {
    if (phase !== 'recording') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stopRecording(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [phase, stopRecording])

  useEffect(() => {
    if (phase !== 'recording') return
    const id = setInterval(() => setElapsed(Date.now() - startedAt.current), 1000)
    return () => clearInterval(id)
  }, [phase])

  if (!available) return null

  const recording = phase === 'recording'

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        disabled={disabled}
        aria-label={recording ? 'Stop dictation' : phase === 'recognizing' ? 'Recognizing speech' : 'Dictate a message'}
        aria-pressed={recording}
        onClick={() => {
          if (recording) {
            stopRecording(true)
            return
          }
          if (phase !== 'idle' || busy.current) return
          busy.current = true
          void startRecording()
        }}
      >
        {recording ? (
          <StopIcon weight="fill" className="text-red-600 dark:text-red-400" />
        ) : phase === 'recognizing' ? (
          <CircleNotchIcon className="motion-safe:animate-spin" />
        ) : (
          <MicrophoneIcon />
        )}
      </Button>
      {recording && (
        <span className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
          <span className="size-2 animate-pulse rounded-full bg-red-600" />
          {formatElapsed(elapsed)}
        </span>
      )}
    </>
  )
}
