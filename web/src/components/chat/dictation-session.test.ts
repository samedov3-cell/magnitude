import { describe, expect, it } from "vitest";
import { DictationSession } from "./dictation-session";
import type { RecorderLike } from "./dictation-session";

const SPEECH = 0.2;
const SILENCE = 0.001;
const STEP = 100;

type Deferred = {
  resolve: (v: string) => void;
  reject: (e: unknown) => void;
  promise: Promise<string>;
};

const deferred = (): Deferred => {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
};

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await tick();
};

class FakeRecorder implements RecorderLike {
  state = "live";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  tail: Blob | null = null;
  starts: number[] = [];
  stops = 0;
  private log?: string[];

  constructor(log?: string[]) {
    this.log = log;
  }

  feed(data: Blob) {
    this.ondataavailable?.({ data });
  }

  start(timeslice: number) {
    this.starts.push(timeslice);
    this.log?.push("start");
  }

  stop() {
    this.stops += 1;
    this.log?.push("stop");
    if (this.tail) {
      const t = this.tail;
      this.tail = null;
      queueMicrotask(() => this.ondataavailable?.({ data: t }));
    }
    queueMicrotask(() => {
      this.state = "inactive";
      this.onstop?.();
    });
  }
}

type HarnessOptions = {
  delays?: number[];
  texts?: string[];
};

const createHarness = (options?: HarnessOptions) => {
  let now = 0;
  const recorders: FakeRecorder[] = [];
  const log: string[] = [];
  const dictated: Array<[string, string]> = [];
  const failures: string[] = [];
  const calls: Array<{ blob: Blob; draft: boolean; d: Deferred }> = [];

  const session = new DictationSession(
    {
      createRecorder: () => {
        const recorder = new FakeRecorder(log);
        recorders.push(recorder);
        return recorder;
      },
      recognize: (blob, draft) => {
        const d = deferred<string>();
        const index = calls.length;
        calls.push({ blob, draft, d });
        const delay = options?.delays?.[index];
        if (delay !== undefined) {
          setTimeout(() => d.resolve(options?.texts?.[index] ?? ""), delay);
        }
        return d.promise;
      },
      onDictated: (shown, next) => {
        dictated.push([shown, next]);
      },
      onFailure: () => {
        failures.push("fail");
      },
    },
    now,
  );

  const level = (rms: number, times: number) => {
    for (let i = 0; i < times; i += 1) {
      now += STEP;
      session.level(rms, now);
    }
  };

  const speak = (ms: number, text?: string) => {
    const steps = Math.round(ms / STEP);
    for (let i = 0; i < steps; i += 1) {
      now += STEP;
      session.level(SPEECH, now);
      if (text && i === 0) recorders[recorders.length - 1].feed(new Blob([text]));
    }
  };

  const hush = (ms: number) => {
    level(SILENCE, Math.round(ms / STEP));
  };

  return { session, recorders, log, dictated, failures, calls, level, speak, hush };
};

describe("DictationSession", () => {
  it("черновик заменяется чистовиком", async () => {
    const h = createHarness();
    h.speak(600, "при");
    const draftPromise = h.session.draft();
    h.calls[0].d.resolve("при");
    await draftPromise;
    expect(h.dictated).toEqual([["", "при"]]);

    h.hush(700);
    await until(() => h.calls.length === 2);
    h.calls[1].d.resolve("привет");
    await tick();
    expect(h.dictated).toEqual([["", "при"], ["при", "привет"]]);
  });

  it("последняя часть записи попадает в чистовик", async () => {
    const h = createHarness();
    h.speak(600, "прив");
    h.recorders[0].tail = new Blob(["вет"]);
    const finishPromise = h.session.finish();
    await until(() => h.calls.length === 1);
    const text = await h.calls[0].blob.text();
    expect(text).toBe("приввет");
    h.calls[0].d.resolve("привет");
    const heard = await finishPromise;
    expect(heard).toBe(true);
    expect(h.dictated).toEqual([["", "привет"]]);
  });

  it("на паузе новый recorder запущен раньше, чем остановлен старый", async () => {
    const h = createHarness();
    h.speak(600);
    h.hush(700);
    expect(h.log).toEqual(["start", "start", "stop"]);
    expect(h.recorders.length).toBe(2);
    expect(h.recorders[0].stops).toBe(1);
    expect(h.recorders[1].starts).toEqual([500]);
  });

  it("два куска — чистовики по порядку, даже если второй готов раньше", async () => {
    const h = createHarness({ delays: [30, 0], texts: ["первый", "второй"] });
    h.speak(600);
    h.hush(700);
    h.speak(600);
    h.hush(700);
    await until(() => h.dictated.length === 2);
    expect(h.dictated).toEqual([["", "первый"], ["", "второй"]]);
  });

  it("черновик нового куска не показывается, пока не показан чистовик прошлого", async () => {
    const h = createHarness();
    h.speak(600, "а");
    h.hush(700);
    // waiting > 0, черновик не должен вызвать recognize
    const draftPromise = h.session.draft();
    await draftPromise;
    expect(h.calls.length).toBe(0);

    await until(() => h.calls.length === 1);
    h.calls[0].d.resolve("а");
    await tick();
    expect(h.dictated).toEqual([["", "а"]]);

    h.speak(600, "б");
    const draft2 = h.session.draft();
    await until(() => h.calls.length === 2);
    expect(h.calls[1].draft).toBe(true);
    h.calls[1].d.resolve("б");
    await draft2;
    expect(h.dictated).toEqual([["", "а"], ["", "б"]]);
  });

  it("опоздавший черновик законченного куска отброшен", async () => {
    const h = createHarness();
    h.speak(600, "а");
    const draftPromise = h.session.draft();
    await until(() => h.calls.length === 1);
    expect(h.calls[0].draft).toBe(true);

    h.hush(700);
    // черновик разрешается после cut — должен быть отброшен
    h.calls[0].d.resolve("черновик");
    await draftPromise;
    expect(h.dictated).toEqual([]);

    await until(() => h.calls.length === 2);
    h.calls[1].d.resolve("итог");
    await tick();
    expect(h.dictated).toEqual([["", "итог"]]);
  });

  it("тишина: recognize не вызван, finish() возвращает false", async () => {
    const h = createHarness();
    h.hush(800);
    const heard = await h.session.finish();
    expect(heard).toBe(false);
    expect(h.calls.length).toBe(0);
    expect(h.dictated).toEqual([]);
  });

  it("cancel: после него onDictated не вызывается", async () => {
    const h = createHarness();
    h.speak(600, "а");
    const draftPromise = h.session.draft();
    await until(() => h.calls.length === 1);
    h.session.cancel();
    h.calls[0].d.resolve("черновик");
    await draftPromise;
    expect(h.dictated).toEqual([]);
    // level после cancel не создаёт новых recorder'ов
    const count = h.recorders.length;
    h.hush(800);
    expect(h.recorders.length).toBe(count);
  });

  it("ошибка чистовика — onFailure один раз, черновик остаётся", async () => {
    const h = createHarness();
    h.speak(600, "а");
    const draftPromise = h.session.draft();
    await until(() => h.calls.length === 1);
    h.calls[0].d.resolve("черновик");
    await draftPromise;
    expect(h.dictated).toEqual([["", "черновик"]]);

    h.hush(700);
    await until(() => h.calls.length === 2);
    h.calls[1].d.reject(new Error("fail"));
    await tick();
    expect(h.failures.length).toBe(1);
    expect(h.dictated).toEqual([["", "черновик"]]);

    // второй кусок тоже падает — onFailure не вызывается повторно
    h.speak(600);
    h.hush(700);
    await until(() => h.calls.length === 3);
    h.calls[2].d.reject(new Error("fail2"));
    await tick();
    expect(h.failures.length).toBe(1);
    expect(h.dictated).toEqual([["", "черновик"]]);
  });
});
