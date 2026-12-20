import { useCallback, useEffect, useRef, useState } from 'react'
import { CircleNotchIcon, MicrophoneIcon, StopIcon } from '@phosphor-icons/react'
import { Button } from '../ui/button'
import { serviceHeaders } from './projects'
import { DictationSession, type RecorderLike } from './dictation-session'
import { serviceUrl } from '../../lib/service-origin'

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

/** The browser's recorder types its handlers around its own event; the session only needs the parts it uses. */
const asRecorder = (recorder: MediaRecorder): RecorderLike => ({
  start: (timeslice) => recorder.start(timeslice),
  stop: () => recorder.stop(),
  get state() {
    return recorder.state
  },
  get mimeType() {
    return recorder.mimeType
  },
  get ondataavailable(): ((event: { data: Blob }) => void) | null {
    return null
  },
  set ondataavailable(handler) {
    recorder.ondataavailable = handler === null ? null : (event) => handler({ data: event.data })
  },
  get onstop(): (() => void) | null {
    return null
  },
  set onstop(handler) {
    recorder.onstop = handler
  },
})

/** Composer button that dictates a message with the service's speech recognition. */
export function MicrophoneButton({
  disabled,
  onDictated,
  notify,
}: {
  disabled: boolean
  onDictated: (shown: string, next: string) => void
  notify: (text: string) => void
}): React.ReactElement | null {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [elapsed, setElapsed] = useState(0)

  const mounted = useRef(true)
  const busy = useRef(false)
  const sessionRef = useRef<DictationSession | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const levelTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const autoStopRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startedAt = useRef(0)
  const hintRef = useRef<string>((navigator.language ?? 'en').slice(0, 2).toLowerCase())
  // The session holds these for the whole recording, so they are kept in refs that are refreshed on
  // every render: it must always call the newest callbacks.
  const onDictatedRef = useRef(onDictated)
  const notifyRef = useRef(notify)
  onDictatedRef.current = onDictated
  notifyRef.current = notify

  const stopTracks = useCallback(() => {
    const stream = streamRef.current
    streamRef.current = null
    if (stream === null) return
    for (const track of stream.getTracks()) track.stop()
  }, [])

  const closeContext = useCallback(() => {
    const context = contextRef.current
    contextRef.current = null
    if (context === null) return
    void context.close().catch(() => undefined)
  }, [])

  const clearTimers = useCallback(() => {
    if (levelTimerRef.current !== null) {
      clearInterval(levelTimerRef.current)
      levelTimerRef.current = null
    }
    if (draftTimerRef.current !== null) {
      clearInterval(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (autoStopRef.current !== null) {
      clearTimeout(autoStopRef.current)
      autoStopRef.current = null
    }
  }, [])

  const recognize = useCallback(async (audio: Blob, draft: boolean): Promise<string> => {
    if (draft) {
      const response = await fetch(
        serviceUrl('/speech?hint=' + encodeURIComponent(hintRef.current) + '&draft=1'),
        { method: 'POST', headers: { ...(await serviceHeaders()), 'content-type': audio.type }, body: audio },
      )
      if (!response.ok) throw new Error('speech request failed')
      const body = (await response.json().catch(() => ({}))) as { text?: string; language?: string }
      return body.text ?? ''
    }
    const started = await fetch(
      serviceUrl('/speech?later=1&hint=' + encodeURIComponent(hintRef.current)),
      { method: 'POST', headers: { ...(await serviceHeaders()), 'content-type': audio.type }, body: audio },
    )
    if (!started.ok) throw new Error('speech request failed')
    const startedBody = (await started.json().catch(() => ({}))) as { id?: string }
    if (typeof startedBody.id !== 'string') throw new Error('speech request failed')
    const deadline = Date.now() + 60_000
    for (;;) {
      const response = await fetch(
        serviceUrl('/speech/result?id=' + encodeURIComponent(startedBody.id)),
        { headers: await serviceHeaders() },
      )
      if (response.status === 202) {
        if (Date.now() >= deadline) throw new Error('speech request failed')
        await new Promise((resolve) => setTimeout(resolve, 400))
        continue
      }
      if (!response.ok) throw new Error('speech request failed')
      const body = (await response.json().catch(() => ({}))) as { text?: string; language?: string }
      if (typeof body.language === 'string' && body.language.length > 0) {
        hintRef.current = body.language
      }
      return body.text ?? ''
    }
  }, [])

  const stopRecording = useCallback(async () => {
    const session = sessionRef.current
    if (session === null) return
    sessionRef.current = null
    clearTimers()
    startedAt.current = 0
    setElapsed(0)
    setPhase('recognizing')
    // The last piece of speech is only complete once the session has finished, so the microphone is
    // released afterwards.
    const heard = await session.finish()
    // Чистовики досчитываются в фоне — микрофон выключен, кнопка в покое.
    stopTracks()
    closeContext()
    if (!heard) notifyRef.current('No speech was heard.')
    sessionRef.current = null
    busy.current = false
    if (mounted.current) setPhase('idle')
  }, [clearTimers, closeContext, stopTracks])

  const cancelRecording = useCallback(() => {
    sessionRef.current?.cancel()
    sessionRef.current = null
    clearTimers()
    startedAt.current = 0
    stopTracks()
    closeContext()
    busy.current = false
    if (mounted.current) {
      setElapsed(0)
      setPhase('idle')
    }
  }, [clearTimers, closeContext, stopTracks])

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
      const context = new AudioContext()
      contextRef.current = context
      const analyser = context.createAnalyser()
      analyser.fftSize = 2048
      context.createMediaStreamSource(stream).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const session = new DictationSession(
        {
          createRecorder: () => asRecorder(new MediaRecorder(stream)),
          recognize,
          onDictated: (shown, next) => onDictatedRef.current(shown, next),
          onFailure: () => notifyRef.current('Dictation failed. Please try again.'),
        },
        performance.now(),
      )
      sessionRef.current = session
      levelTimerRef.current = setInterval(() => {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
        session.level(Math.sqrt(sum / samples.length), performance.now())
      }, 50)
      draftTimerRef.current = setInterval(() => {
        void session.draft()
      }, 150)
      void (async () => {
        try {
          await fetch(serviceUrl('/speech/warm'), { method: 'POST', headers: await serviceHeaders() })
        } catch {
          // Warming is best effort: the next request will report any real failure.
        }
      })()
      startedAt.current = Date.now()
      setElapsed(0)
      setPhase('recording')
      if (autoStopRef.current !== null) clearTimeout(autoStopRef.current)
      autoStopRef.current = setTimeout(() => void stopRecording(), MAX_RECORDING_MS)
    } catch (error) {
      busy.current = false
      stopTracks()
      closeContext()
      const name = errorName(error)
      notifyRef.current(
        name === 'NotAllowedError'
          ? 'Allow the microphone to dictate.'
          : name === 'NotFoundError'
            ? 'No microphone was found.'
            : 'Dictation failed. Please try again.',
      )
    }
  }, [clearTimers, closeContext, recognize, stopRecording, stopTracks])

  useEffect(() => {
    mounted.current = true
    void (async () => {
      try {
        const response = await fetch(serviceUrl('/speech'), { headers: await serviceHeaders() })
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
      sessionRef.current?.cancel()
      // После стопа сеанс уже закончен (sessionRef.current === null) — не отменять.
      sessionRef.current = null
      clearTimers()
      stopTracks()
      closeContext()
    }
  }, [clearTimers, closeContext, stopTracks])

  useEffect(() => {
    if (phase !== 'recording') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancelRecording()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cancelRecording, phase])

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
            void stopRecording()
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
