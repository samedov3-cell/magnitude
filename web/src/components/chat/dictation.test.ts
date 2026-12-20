import { describe, expect, it } from "vitest";
import { PauseDetector, joinText, pickPrecise, replaceDictated } from "./dictation";

const feed = (d: PauseDetector, level: number, from: number, to: number, step = 100): string[] => {
  const out: string[] = [];
  for (let t = from; t <= to; t += step) out.push(d.push(level, t));
  return out;
};

describe("PauseDetector", () => {
  it("пауза после речи даёт ровно один cut", () => {
    const d = new PauseDetector();
    const speech = feed(d, 0.2, 0, 2000);
    expect(speech).toContain("speech");
    expect(speech).not.toContain("cut");

    const silence = feed(d, 0.001, 2100, 4000);
    expect(silence.filter((r) => r === "cut")).toHaveLength(1);
    expect(silence).toContain("silence");
    expect(d.hasSpeech()).toBe(true);
  });

  it("тишина без речи не даёт cut никогда", () => {
    const d = new PauseDetector();
    const res = feed(d, 0.001, 0, 30000);
    expect(res).not.toContain("cut");
    expect(res.every((r) => r === "silence")).toBe(true);
    expect(d.hasSpeech()).toBe(false);
  });

  it("шумный фон 0.02 перестаёт считаться речью, а речь 0.2 поверх него считается", () => {
    const d = new PauseDetector();
    const noise = feed(d, 0.02, 0, 5000);
    expect(noise.slice(10)).not.toContain("speech");
    expect(noise).not.toContain("cut");

    const speech = feed(d, 0.2, 5000, 8000);
    expect(speech).toContain("speech");
    expect(speech).not.toContain("cut");
    expect(d.hasSpeech()).toBe(true);
  });

  it("непрерывная речь режется на maxMs", () => {
    const d = new PauseDetector();
    const res = feed(d, 0.2, 0, 30000);
    const cuts = res.filter((r) => r === "cut");
    expect(cuts).toHaveLength(1);
    expect(res.indexOf("cut") * 100).toBeGreaterThanOrEqual(25000);
    expect(res.slice(res.indexOf("cut") + 1)).toContain("speech");
  });

  it("reset обнуляет накопленное", () => {
    const d = new PauseDetector();
    feed(d, 0.2, 0, 2000);
    d.reset(2000);
    expect(d.hasSpeech()).toBe(false);
    expect(feed(d, 0.001, 2100, 5000)).not.toContain("cut");
  });
});

describe("joinText", () => {
  it("дописывает через пробел", () => {
    expect(joinText("", "мир")).toBe("мир");
    expect(joinText("привет", "мир")).toBe("привет мир");
    expect(joinText("привет ", "мир")).toBe("привет мир");
    expect(joinText("привет\n", "мир")).toBe("привет\nмир");
  });

  it("пустой text ничего не меняет", () => {
    expect(joinText("привет", "")).toBe("привет");
    expect(joinText("", "")).toBe("");
  });
});

describe("pickPrecise", () => {
  it("пустой quick — берём precise, пустой precise — quick", () => {
    expect(pickPrecise("", "альфа")).toBe("альфа");
    expect(pickPrecise("альфа", "")).toBe("альфа");
    expect(pickPrecise("", "")).toBe("");
  });

  it("оборванный точный текст не заменяет быстрый", () => {
    expect(pickPrecise("через голос.", "через гу...")).toBe("через голос.");
    expect(pickPrecise("через голос", "через гу…")).toBe("через голос");
  });

  it("если оба оборваны, берём precise", () => {
    expect(pickPrecise("через гу...", "через г...")).toBe("через г...");
  });

  it("слишком короткий или длинный precise отбрасывается", () => {
    const quick = "один два три четыре пять";
    expect(pickPrecise(quick, "один два")).toBe(quick);
    expect(pickPrecise(quick, "один два три четыре пять шесть семь восемь десять одиннадцать")).toBe(quick);
  });

  it("в коротком quick проверка числа слов не применяется", () => {
    expect(pickPrecise("очень коротко", "совсем иначе")).toBe("совсем иначе");
  });

  it("знак конца фразы переносится на precise", () => {
    expect(pickPrecise("привет мир.", "привет мир")).toBe("привет мир.");
    expect(pickPrecise("кто там?", "кто там")).toBe("кто там?");
    expect(pickPrecise("вот так!", "вот так")).toBe("вот так!");
  });

  it("precise со своим знаком конца фразы не меняется", () => {
    expect(pickPrecise("привет мир.", "привет мир.")).toBe("привет мир.");
    expect(pickPrecise("привет мир.", "привет мир!")).toBe("привет мир!");
  });
});

describe("replaceDictated", () => {
  it("пустой черновик — просто дописывает", () => {
    expect(replaceDictated("привет", "", "мир")).toBe("привет мир");
    expect(replaceDictated("", "", "мир")).toBe("мир");
    expect(replaceDictated("привет", "", "")).toBe("привет");
  });

  it("заменяет конец строки", () => {
    expect(replaceDictated("я сказал привет", "привет", "пока")).toBe("я сказал пока");
  });

  it("сохраняет набранное человеком до черновика", () => {
    expect(replaceDictated("ок привет", "привет", "пока")).toBe("ок пока");
  });

  it("сохраняет набранное человеком после черновика", () => {
    expect(replaceDictated("привет мир", "привет", "пока")).toBe("пока мир");
    expect(replaceDictated("да да", "да", "нет")).toBe("да нет");
  });

  it("правка внутри черновика руками — строка не меняется", () => {
    expect(replaceDictated("привет, мир!", "привет мир", "пока")).toBe("привет, мир!");
  });

  it("пустой next убирает черновик и лишний пробел", () => {
    expect(replaceDictated("я сказал привет", "привет", "")).toBe("я сказал");
    expect(replaceDictated("привет мир пока", "мир", "")).toBe("привет пока");
    expect(replaceDictated("привет", "привет", "")).toBe("");
  });
});
