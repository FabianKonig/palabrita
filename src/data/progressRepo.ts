import type { Direction, Settings } from "../domain/types";
import { getDb } from "./db";
import { createSettings } from "./settingsRepo";

/**
 * Setzt den Lernfortschritt zurück (SPEC §10.3): löscht alle Karten und würfelt
 * `orderSeed` und `startedAt` neu. `maxLevel` und `theme` bleiben. Beides geschieht in
 * **einer** Transaktion, es bleibt also nie ein halber Zustand zurück. Gibt den neuen
 * Einstellungs-Datensatz zurück.
 */
export async function resetProgress(): Promise<Settings> {
  const db = await getDb();
  const tx = db.transaction(["cards", "settings"], "readwrite");
  const old = await tx.objectStore("settings").get("main");
  const fresh = createSettings();
  const next: Settings = old
    ? { ...fresh, maxLevel: old.maxLevel, theme: old.theme }
    : fresh;
  await Promise.all([
    tx.objectStore("cards").clear(),
    tx.objectStore("settings").put(next, "main"),
    tx.done,
  ]);
  return next;
}

/**
 * „Demnächst lernen“ (SPEC §3.3b, §3.3c, §14.7, §14.8): löscht beide Karten der Vokabel und merkt sie vor
 * (`Settings.learnSoon`). Alles in **einer** Transaktion über `cards` und `settings`, damit nie ein
 * halber Zustand bleibt. Ob die ID im Vokabelbestand existiert, wird nicht geprüft. Gibt den
 * gespeicherten Einstellungs-Datensatz zurück und ob die Vokabel Lernstand hatte.
 */
export async function markLearnSoon(
  vocabId: string,
): Promise<{ settings: Settings; hadProgress: boolean }> {
  const db = await getDb();
  const tx = db.transaction(["cards", "settings"], "readwrite");
  const cards = tx.objectStore("cards");
  const settingsStore = tx.objectStore("settings");
  const keys: [string, Direction][] = [
    [vocabId, "de-es"],
    [vocabId, "es-de"],
  ];
  const [existing, stored] = await Promise.all([
    Promise.all(keys.map((k) => cards.get(k))),
    settingsStore.get("main"),
  ]);
  const hadProgress = existing.some((c) => c !== undefined);
  const current = stored ?? createSettings();
  const learnSoon = current.learnSoon ?? [];
  const next: Settings = {
    ...current,
    // immer ans Ende: erneutes Vormerken rückt das Wort nach vorn (SPEC §3.3c, §14.8)
    learnSoon: [...learnSoon.filter((id) => id !== vocabId), vocabId],
  };
  await Promise.all([
    ...keys.map((k) => cards.delete(k)),
    settingsStore.put(next, "main"),
    tx.done,
  ]);
  return { settings: next, hadProgress };
}
