import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newCard, review } from "../domain/srs";
import { getAllCards, saveReview } from "./cardRepo";
import { closeDb, getDb } from "./db";
import { markLearnSoon, resetProgress } from "./progressRepo";
import { getSettings, saveSettings } from "./settingsRepo";

const NOW = new Date(2026, 0, 15, 10, 0).getTime();

beforeEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resetProgress", () => {
  it("deletes all cards of both directions", async () => {
    await saveReview(review(newCard("v1", "de-es", NOW), "good", NOW));
    await saveReview(review(newCard("v1", "es-de", NOW), "again", NOW));
    await saveReview(review(newCard("v2", "de-es", NOW), "good", NOW));
    expect(await getAllCards()).toHaveLength(3);

    await resetProgress();

    expect(await getAllCards()).toEqual([]);
  });

  it("keeps maxLevel and theme", async () => {
    await saveSettings({ maxLevel: "A2", theme: "dark" });
    const saved = await resetProgress();
    expect(saved).toMatchObject({ maxLevel: "A2", theme: "dark" });
    expect(await getSettings()).toEqual(saved);
  });

  it("starts over: new orderSeed and startedAt, stored and returned", async () => {
    const first = await getSettings();
    const newSeed = first.orderSeed === 7 ? 8 : 7;
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((
      a: Uint32Array,
    ) => {
      a[0] = newSeed;
      return a;
    }) as never);
    const before = Date.now();

    const saved = await resetProgress();

    expect(saved.orderSeed).toBe(newSeed);
    expect(saved.orderSeed).not.toBe(first.orderSeed);
    expect(saved.startedAt).toBeGreaterThanOrEqual(before);
    expect(saved.startedAt).toBeLessThanOrEqual(Date.now());
    await closeDb(); // reload
    expect(await getSettings()).toEqual(saved);
  });

  it("works on an empty database (no cards, no settings yet) and creates defaults", async () => {
    const saved = await resetProgress();
    expect(saved).toMatchObject({ maxLevel: "B1", theme: "system" });
    expect(await getAllCards()).toEqual([]);
    expect(await getSettings()).toEqual(saved);
  });

  it("allows learning again afterwards: a card saved after the reset is the only one", async () => {
    await saveReview(review(newCard("v1", "de-es", NOW), "good", NOW));
    await resetProgress();
    await saveReview(review(newCard("v1", "de-es", NOW), "good", NOW));
    expect(await getAllCards()).toHaveLength(1);
  });
});

describe("markLearnSoon", () => {
  it("entry with both cards: deletes both, keeps other cards, marks it, keeps the other settings", async () => {
    await saveSettings({ maxLevel: "A2", theme: "dark" });
    const before = await getSettings();
    await saveReview(review(newCard("v1", "de-es", NOW), "good", NOW));
    await saveReview(review(newCard("v1", "es-de", NOW), "again", NOW));
    await saveReview(review(newCard("v2", "de-es", NOW), "good", NOW));
    const others = (await getAllCards()).filter((c) => c.vocabId === "v2");

    const { settings, hadProgress } = await markLearnSoon("v1");

    expect(hadProgress).toBe(true);
    expect(await getAllCards()).toEqual(others);
    expect(settings.learnSoon).toEqual(["v1"]);
    expect(settings).toEqual({ ...before, learnSoon: ["v1"] });
    expect(await getSettings()).toEqual(settings);
  });

  it("entry with one card: hadProgress is true, the card is gone", async () => {
    await saveReview(review(newCard("v1", "es-de", NOW), "good", NOW));
    const { hadProgress } = await markLearnSoon("v1");
    expect(hadProgress).toBe(true);
    expect(await getAllCards()).toEqual([]);
  });

  it("entry without cards: hadProgress is false, cards of others stay", async () => {
    await saveReview(review(newCard("v2", "de-es", NOW), "good", NOW));
    const cards = await getAllCards();
    const { settings, hadProgress } = await markLearnSoon("v1");
    expect(hadProgress).toBe(false);
    expect(settings.learnSoon).toEqual(["v1"]);
    expect(await getAllCards()).toEqual(cards);
  });

  it("the same id twice in a row: stored once; several ids are collected in marking order", async () => {
    await markLearnSoon("v1");
    await markLearnSoon("v1");
    expect((await getSettings()).learnSoon).toEqual(["v1"]);
    await markLearnSoon("v2");
    expect((await getSettings()).learnSoon).toEqual(["v1", "v2"]);
  });

  it("marking again moves the id to the end (SPEC §3.3c)", async () => {
    await markLearnSoon("v1");
    await markLearnSoon("v2");
    const { settings } = await markLearnSoon("v1");
    expect(settings.learnSoon).toEqual(["v2", "v1"]);
    expect((await getSettings()).learnSoon).toEqual(["v2", "v1"]);
  });

  it("a second tap deletes a card that was learned in between and keeps the mark", async () => {
    await markLearnSoon("v1");
    await saveReview(review(newCard("v1", "de-es", NOW), "good", NOW));
    const { hadProgress, settings } = await markLearnSoon("v1");
    expect(hadProgress).toBe(true);
    expect(settings.learnSoon).toEqual(["v1"]);
    expect(await getAllCards()).toEqual([]);
  });

  it("without a settings record: creates it with orderSeed and startedAt", async () => {
    const before = Date.now();
    const { settings } = await markLearnSoon("v1");
    expect(settings).toMatchObject({ maxLevel: "B1", theme: "system" });
    expect(typeof settings.orderSeed).toBe("number");
    expect(settings.startedAt).toBeGreaterThanOrEqual(before);
    expect(settings.learnSoon).toEqual(["v1"]);
    await closeDb(); // reload
    expect(await getSettings()).toEqual(settings);
  });

  describe("existing data (record without learnSoon, SPEC §10.4)", () => {
    const old = {
      maxLevel: "A2" as const,
      theme: "light" as const,
      orderSeed: 123,
      startedAt: NOW - 1000,
    };
    beforeEach(async () => {
      await (await getDb()).put("settings", old, "main");
    });

    it("getSettings returns it unchanged, without learnSoon", async () => {
      const got = await getSettings();
      expect(got).toEqual(old);
      expect("learnSoon" in got).toBe(false);
    });

    it("markLearnSoon only adds learnSoon", async () => {
      const { settings } = await markLearnSoon("v1");
      expect(settings).toEqual({ ...old, learnSoon: ["v1"] });
    });

    it("duplicates in the stored list (artificial): marking again leaves one entry at the end, other fields unchanged", async () => {
      await (
        await getDb()
      ).put("settings", { ...old, learnSoon: ["v1", "v2", "v1"] }, "main");
      const { settings } = await markLearnSoon("v1");
      expect(settings).toEqual({ ...old, learnSoon: ["v2", "v1"] });
      expect(await getSettings()).toEqual(settings);
    });

    it("saveSettings keeps learnSoon", async () => {
      await markLearnSoon("v1");
      const saved = await saveSettings({ maxLevel: "B1", theme: "dark" });
      expect(saved).toEqual({
        ...old,
        maxLevel: "B1",
        theme: "dark",
        learnSoon: ["v1"],
      });
    });

    it("resetProgress removes learnSoon", async () => {
      await markLearnSoon("v1");
      const saved = await resetProgress();
      expect("learnSoon" in saved).toBe(false);
      expect(saved).toMatchObject({ maxLevel: "A2", theme: "light" });
      expect("learnSoon" in (await getSettings())).toBe(false);
    });
  });
});
