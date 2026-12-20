export type PauseResult = "speech" | "silence" | "cut";

/** Минимальная речь в куске, чтобы считать, что человек говорил. */
const MIN_SPEECH = 200;

/**
 * Детектор пауз по уровню громкости (RMS 0..1). Чистая логика:
 * ни React, ни браузерных API — время и уровень приходят снаружи.
 */
export class PauseDetector {
  private readonly pauseMs: number;
  private readonly minSpeechMs: number;
  private readonly maxMs: number;

  /** Плавная оценка фона. */
  private noise = 0.005;
  /** Длительность речи в текущем куске. */
  private speechMs = 0;
  /** Длительность тишины в текущем куске. */
  private silenceMs = 0;
  private lastNow: number | null = null;
  private chunkStart = 0;
  /** Речь в только что закончившемся куске — нужна после "cut". */
  private lastChunkSpeechMs = 0;

  constructor(options?: { pauseMs?: number; minSpeechMs?: number; maxMs?: number }) {
    this.pauseMs = options?.pauseMs ?? 700;
    this.minSpeechMs = options?.minSpeechMs ?? 600;
    this.maxMs = options?.maxMs ?? 25000;
  }

  private limit(): number {
    return Math.max(0.012, this.noise * 3);
  }

  push(level: number, now: number): PauseResult {
    if (this.lastNow === null) {
      this.lastNow = now;
      this.chunkStart = now;
    }
    const dt = Math.max(0, now - this.lastNow);
    this.lastNow = now;

    const limit = this.limit();
    if (level < limit) {
      this.noise += (level - this.noise) * 0.05;
      this.silenceMs += dt;
    } else {
      // фон, который почти дотягивает до порога, медленно подтягиваем к нему,
      // иначе постоянный шум 0.02 навсегда остался бы "речью"
      if (level < limit * 2) this.noise += (level - this.noise) * 0.03;
      this.speechMs += dt;
      this.silenceMs = 0;
    }

    if (this.speechMs >= this.minSpeechMs && this.silenceMs >= this.pauseMs) {
      return this.cut(now);
    }
    if (this.speechMs > 0 && now - this.chunkStart >= this.maxMs) {
      return this.cut(now);
    }
    return level < limit ? "silence" : "speech";
  }

  /** Была ли в текущем куске речь не меньше 200 мс (сразу после cut — в закончившемся). */
  hasSpeech(): boolean {
    return this.speechMs >= MIN_SPEECH || this.lastChunkSpeechMs >= MIN_SPEECH;
  }

  reset(now: number): void {
    this.lastNow = now;
    this.chunkStart = now;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.lastChunkSpeechMs = 0;
  }

  private cut(now: number): PauseResult {
    this.lastChunkSpeechMs = this.speechMs;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.chunkStart = now;
    return "cut";
  }
}

const countWords = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

const ELLIPSIS = /(?:\.\.\.|…)$/;
const SENTENCE_END = /([.?!])$/;
const WORD_OR_DIGIT = /[\p{L}\p{N}]$/u;

/**
 * Точный текст нельзя принимать вслепую: модель иногда рвёт конец фразы
 * или теряет/наплывает слова. Если точный текст выглядит хуже быстрого —
 * оставляем быстрый.
 */
export const pickPrecise = (quick: string, precise: string): string => {
  if (!precise) return quick;
  if (!quick) return precise;
  // точный оборван на середине — быстрый целее
  if (ELLIPSIS.test(precise) && !ELLIPSIS.test(quick)) return quick;
  const quickWords = countWords(quick);
  if (quickWords >= 4) {
    const preciseWords = countWords(precise);
    if (preciseWords < quickWords * 0.6 || preciseWords > quickWords * 1.6) return quick;
  }
  const sign = quick.match(SENTENCE_END)?.[1];
  if (sign && WORD_OR_DIGIT.test(precise)) return precise + sign;
  return precise;
};

/** Дописывает text к before через пробел. */
export const joinText = (before: string, text: string): string => {
  if (!text) return before;
  if (!before) return text;
  if (/\s$/.test(before)) return before + text;
  return before + " " + text;
};

/** Заменяет показанный черновик shown новым текстом next в поле сообщения. */
export const replaceDictated = (current: string, shown: string, next: string): string => {
  if (!shown) return joinText(current, next);
  if (current.endsWith(shown)) {
    const head = current.slice(0, current.length - shown.length);
    return next ? head + next : head.replace(/\s+$/, "");
  }
  const at = current.lastIndexOf(shown);
  if (at < 0) return current;
  const head = current.slice(0, at);
  const tail = current.slice(at + shown.length);
  if (!next) {
    const h = head.replace(/\s+$/, "");
    if (!tail) return h;
    return /^\s/.test(tail) ? h + tail : h + " " + tail;
  }
  return head + next + tail;
};
