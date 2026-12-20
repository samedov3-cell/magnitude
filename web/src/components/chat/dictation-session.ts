import { PauseDetector, pickPrecise } from "./dictation";

export interface RecorderLike {
  start(timeslice: number): void;
  stop(): void;
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
}

export interface SessionDeps {
  createRecorder: () => RecorderLike;
  recognize: (audio: Blob, draft: boolean) => Promise<string>;
  onDictated: (shown: string, next: string) => void;
  onFailure: () => void;
}

type Segment = {
  recorder: RecorderLike;
  parts: Blob[];
  shown: string;
  drafted: number;
  finished: boolean;
  speech: boolean;
  stopped: Promise<void>;
};

export class DictationSession {
  private readonly deps: SessionDeps;
  private readonly detector: PauseDetector;
  private current: Segment;
  private quick: Promise<void> = Promise.resolve();
  private slow: Promise<void> = Promise.resolve();
  private ended = false;
  private cancelled = false;
  private failed = false;
  private heard = false;
  private drafting: Segment | null = null;
  private finishPromise: Promise<boolean> | null = null;

  constructor(deps: SessionDeps, now: number, detector = new PauseDetector()) {
    this.deps = deps;
    this.detector = detector;
    detector.reset(now);
    this.current = this.open();
  }

  private open(): Segment {
    const parts: Blob[] = [];
    let resolveStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    const recorder = this.deps.createRecorder();
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) parts.push(event.data);
    };
    recorder.onstop = () => resolveStopped();
    recorder.start(200);
    return { recorder, parts, shown: "", drafted: 0, finished: false, speech: false, stopped };
  }

  level(rms: number, now: number): void {
    if (this.ended || this.cancelled) return;
    const result = this.detector.push(rms, now);
    if (result === "cut") {
      const old = this.current;
      old.speech = this.detector.hasSpeech();
      this.detector.reset(now);
      this.current = this.open();
      this.close(old);
    }
  }

  private close(segment: Segment): void {
    segment.finished = true;
    segment.recorder.stop();
    const blob = () => new Blob(segment.parts, { type: segment.recorder.mimeType });
    this.quick = this.quick
      .then(async () => {
        await segment.stopped;
        if (this.cancelled) return;
        if (!segment.speech) {
          if (segment.shown) this.deps.onDictated(segment.shown, "");
          return;
        }
        this.heard = true;
        try {
          const text = (await this.deps.recognize(blob(), true)).trim();
          if (this.cancelled) return;
          if (text && text !== segment.shown) {
            this.deps.onDictated(segment.shown, text);
            segment.shown = text;
          }
        } catch {
          // ошибку быстрого текста молча пропускаем
        }
        // ставим тот же кусок в медленную очередь
        this.slow = this.slow.then(async () => {
          try {
            const text = (await this.deps.recognize(blob(), false)).trim();
            const next = pickPrecise(segment.shown, text);
            if (this.cancelled) return;
            if (next && next !== segment.shown) {
              this.deps.onDictated(segment.shown, next);
              segment.shown = next;
            }
          } catch {
            if (!this.failed && !segment.shown) {
              this.failed = true;
              this.deps.onFailure();
            }
          }
        });
      });
  }

  async draft(): Promise<void> {
    if (this.ended || this.cancelled) return;
    const segment = this.current;
    if (this.drafting) return;
    if (!this.detector.hasSpeech()) return;
    if (segment.parts.length === segment.drafted) return;
    this.drafting = segment;
    segment.drafted = segment.parts.length;
    try {
      // ждём, пока быстрая очередь покажет текст прошлого куска — порядок слов сохраняется
      await this.quick;
      if (this.cancelled) return;
      const text = (await this.deps.recognize(blob(segment), true)).trim();
      if (segment.finished || this.cancelled) return;
      if (!text || text === segment.shown) return;
      this.deps.onDictated(segment.shown, text);
      segment.shown = text;
    } catch {
      // ошибки черновика молча пропускаем
    } finally {
      this.drafting = null;
    }
  }

  finish(): Promise<boolean> {
    if (this.finishPromise) return this.finishPromise;
    this.ended = true;
    this.current.speech = this.detector.hasSpeech();
    this.close(this.current);
    this.finishPromise = this.quick.then(() => this.heard);
    return this.finishPromise;
  }

  /** Дождаться и медленной очереди (чистовики досчитаны). */
  settled(): Promise<void> {
    return this.quick.then(() => this.slow).then(() => undefined);
  }

  cancel(): void {
    this.ended = true;
    this.cancelled = true;
    this.current.recorder.stop();
  }
}

const blob = (segment: Segment): Blob =>
  new Blob(segment.parts, { type: segment.recorder.mimeType });
