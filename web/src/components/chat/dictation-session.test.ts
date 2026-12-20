import { describe, expect, it } from "vitest";
import { DictationSession } from "./dictation-session";
import type { RecorderLike } from "./dictation-session";

const SPEECH = 0.2;
const SILENCE = 0.001;
const STEP = 100;

type Deferred<T> = {
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
  promise: Promise<T>;
};

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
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

const createHarness = () => {
  let now = 0;
  const recorders: FakeRecorder[] = [];
  const log: string[] = [];
  const dictated: Array<[string, string]> = [];
  const failures: string[] = [];
  const calls: Array<{ blob: Blob; draft: boolean; d: Deferred<string> }> = [];

  const session = new DictationSession(
    {
      createRecorder: () => {
        const recorder = new FakeRecorder(log);
        recorders.push(recorder);
        return recorder;
      },
      recognize: (blob, draft) => {
        const d = deferred<string>();
        calls.push({ blob, draft, d });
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

  return {
    session,
    recorders,
    log,
    dictated,
    failures,
    calls,
    level,
    speak,
    hush,
    drafts: () => calls.filter((c) => c.draft),
    finals: () => calls.filter((c) => !c.draft),
  };
};

describe("DictationSession", () => {
  it("быстрый текст показывается сразу, чистовик исправляет его в фоне", async () => {
    const h = createHarness();
    h.speak(600, "при");
    const draftPromise = h.session.draft();
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("при");
    await draftPromise;
    expect(h.dictated).toEqual([["", "при"]]);

    h.hush(700);
    await until(() => h.drafts().length === 2);
    h.drafts()[1].d.resolve("привет");
    await until(() => h.dictated.length === 2);
    expect(h.dictated).toEqual([["", "при"], ["при", "привет"]]);
  });

  it("последняя часть записи попадает в быстрый текст", async () => {
    const h = createHarness();
    h.speak(600, "прив");
    h.recorders[0].tail = new Blob(["вет"]);
    const finishPromise = h.session.finish();
    await until(() => h.drafts().length === 1);
    const text = await h.drafts()[0].blob.text();
    expect(text).toBe("приввет");
    h.drafts()[0].d.resolve("привет");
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
    expect(h.recorders[1].starts).toEqual([200]);
  });

  it("два куска — быстрый текст по порядку", async () => {
    const h = createHarness();
    h.speak(600);
    h.hush(700);
    h.speak(600);
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("первый");
    await until(() => h.drafts().length === 2);
    h.drafts()[1].d.resolve("второй");
    await until(() => h.dictated.length === 2);
    expect(h.dictated).toEqual([["", "первый"], ["", "второй"]]);
  });

  it("черновик нового куска показывается, пока чистовик прошлого ещё считается", async () => {
    const h = createHarness();
    h.speak(600, "а");
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("а");
    await until(() => h.dictated.length === 1);
    expect(h.dictated).toEqual([["", "а"]]);

    // чистовик прошлого ещё не готов, но черновик нового уже показывается
    h.speak(600, "б");
    const draft2 = h.session.draft();
    await until(() => h.drafts().length === 2);
    expect(h.drafts()[1].draft).toBe(true);
    h.drafts()[1].d.resolve("б");
    await draft2;
    expect(h.dictated).toEqual([["", "а"], ["", "б"]]);

    // чистовик прошлого заменяет именно свой текст
    await until(() => h.finals().length === 1);
    h.finals()[0].d.resolve("альфа");
    await until(() => h.dictated.length === 3);
    expect(h.dictated).toEqual([["", "а"], ["", "б"], ["а", "альфа"]]);
  });

  it("чистовик прошлого куска заменяет именно свой текст", async () => {
    const h = createHarness();
    h.speak(600, "а");
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("а");
    await until(() => h.dictated.length === 1);

    h.speak(600, "б");
    h.hush(700);
    await until(() => h.drafts().length === 2);
    h.drafts()[1].d.resolve("б");
    await until(() => h.dictated.length === 2);
    expect(h.dictated).toEqual([["", "а"], ["", "б"]]);

    // чистовик первого куска исправляет именно его показанный текст
    await until(() => h.finals().length === 1);
    h.finals()[0].d.resolve("альфа");
    await until(() => h.dictated.length === 3);
    expect(h.dictated[2]).toEqual(["а", "альфа"]);
  });

  it("finish() не ждёт чистовика, settled() ждёт", async () => {
    const h = createHarness();
    h.speak(600, "а");
    const finishPromise = h.session.finish();
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("а");
    const heard = await finishPromise;
    expect(heard).toBe(true);
    expect(h.dictated).toEqual([["", "а"]]);

    // чистовик ещё не готов — settled() не разрешается
    let settledDone = false;
    void h.session.settled().then(() => {
      settledDone = true;
    });
    await until(() => h.finals().length === 1);
    await tick();
    expect(settledDone).toBe(false);

    h.finals()[0].d.resolve("точно");
    await until(() => settledDone);
    expect(h.dictated).toEqual([["", "а"], ["а", "точно"]]);
  });

  it("опоздавший черновик законченного куска отброшен", async () => {
    const h = createHarness();
    h.speak(600, "а");
    const draftPromise = h.session.draft();
    await until(() => h.drafts().length === 1);
    expect(h.drafts()[0].draft).toBe(true);

    h.hush(700);
    // черновик разрешается после cut — должен быть отброшен
    h.drafts()[0].d.resolve("черновик");
    await draftPromise;
    expect(h.dictated).toEqual([]);

    await until(() => h.drafts().length === 2);
    h.drafts()[1].d.resolve("итог");
    await until(() => h.dictated.length === 1);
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
    await until(() => h.drafts().length === 1);
    h.session.cancel();
    h.drafts()[0].d.resolve("черновик");
    await draftPromise;
    expect(h.dictated).toEqual([]);
    // level после cancel не создаёт новых recorder'ов
    const count = h.recorders.length;
    h.hush(800);
    expect(h.recorders.length).toBe(count);
  });

  it("ошибка чистовика при показанном быстром тексте не вызывает onFailure", async () => {
    const h = createHarness();
    h.speak(600, "а");
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("черновик");
    await until(() => h.dictated.length === 1);
    expect(h.dictated).toEqual([["", "черновик"]]);

    await until(() => h.finals().length === 1);
    h.finals()[0].d.reject(new Error("fail"));
    await tick();
    await tick();
    expect(h.failures.length).toBe(0);
    expect(h.dictated).toEqual([["", "черновик"]]);
  });

  it("обрыв точного текста не заменяет показанный", async () => {
    const h = createHarness();
    h.speak(600, "через голос");
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("через голос.");
    await until(() => h.dictated.length === 1);
    expect(h.dictated).toEqual([["", "через голос."]]);

    await until(() => h.finals().length === 1);
    h.finals()[0].d.resolve("через гу...");
    await tick();
    await tick();
    expect(h.dictated).toEqual([["", "через голос."]]);
  });

  it("ошибка чистовика, когда ничего не показано, — onFailure один раз", async () => {
    const h = createHarness();
    h.speak(600);
    h.hush(700);
    await until(() => h.drafts().length === 1);
    h.drafts()[0].d.resolve("");
    await until(() => h.finals().length === 1);
    h.finals()[0].d.reject(new Error("fail"));
    await tick();
    expect(h.failures.length).toBe(1);
    await tick();
    expect(h.dictated).toEqual([]);

    // второй кусок тоже падает — onFailure не вызывается повторно
    h.speak(600);
    h.hush(700);
    await until(() => h.drafts().length === 2);
    h.drafts()[1].d.resolve("");
    await until(() => h.finals().length === 2);
    h.finals()[1].d.reject(new Error("fail2"));
    await tick();
    expect(h.failures.length).toBe(1);
    await tick();
    expect(h.dictated).toEqual([]);
  });
});
