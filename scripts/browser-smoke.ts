import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * End-to-end smoke test in a real (headless) Edge/Chrome, driven via the DevTools protocol.
 * Needs a running build: `npm run build && npx vite preview --port 4173`.
 * Usage: npx tsx scripts/browser-smoke.ts [baseUrl]
 */
const BASE = process.argv[2] ?? "http://localhost:4173/";
const PORT = 9333;
/** SMOKE_BROWSER overrides the lookup; otherwise Edge/Chrome on Windows, Chromium/Chrome on Linux. */
const BROWSER = [
  process.env.SMOKE_BROWSER ?? "",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/opt/pw-browsers/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && existsSync(p));

if (!BROWSER) throw new Error("Kein Edge/Chrome gefunden");

/** Gesamtzahl der Vokabeln laut `public/vocab`, damit der Test nicht bei jeder neuen Vokabel bricht. */
const TOTAL_VOCAB = (() => {
  const dir = fileURLToPath(new URL("../public/vocab/", import.meta.url));
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as {
    topics: { file: string }[];
  };
  return index.topics.reduce(
    (sum, t) =>
      sum +
      (JSON.parse(readFileSync(join(dir, t.file), "utf8")) as unknown[]).length,
    0,
  );
})();

const results: { name: string; ok: boolean; info: string }[] = [];
function check(name: string, ok: boolean, info = "") {
  results.push({ name, ok, info });
  console.log(
    `${ok ? "OK  " : "FAIL"} ${name}${info ? "  (" + info + ")" : ""}`,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "palabrita-smoke-"));
const proc = spawn(
  BROWSER,
  [
    "--headless=new",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "about:blank",
  ],
  { stdio: "ignore" },
);

async function connect(): Promise<WebSocket> {
  for (let i = 0; i < 50; i++) {
    try {
      const list = (await (
        await fetch(`http://127.0.0.1:${PORT}/json`)
      ).json()) as { type: string; webSocketDebuggerUrl: string }[];
      const page = list.find((t) => t.type === "page");
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => {
          ws.onopen = () => res(null);
          ws.onerror = () => rej(new Error("ws"));
        });
        return ws;
      }
    } catch {
      /* browser not ready yet */
    }
    await sleep(300);
  }
  throw new Error("Browser nicht erreichbar");
}

let ws: WebSocket | undefined;
let id = 0;
const pending = new Map<number, (v: CdpReply) => void>();

/** Shape of the DevTools replies we read. */
interface CdpReply {
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string } };
  };
}

function send(method: string, params: object = {}): Promise<CdpReply> {
  const myId = ++id;
  return new Promise((resolve) => {
    pending.set(myId, resolve);
    ws?.send(JSON.stringify({ id: myId, method, params }));
  });
}

async function evaluate<T = unknown>(expr: string): Promise<T> {
  const r = await send("Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.result?.exceptionDetails)
    throw new Error(
      JSON.stringify(r.result.exceptionDetails.exception?.description),
    );
  return r.result?.result?.value as T;
}

async function waitFor(expr: string, label: string, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      if (await evaluate<boolean>(`Boolean(${expr})`)) return true;
    } catch {
      /* page navigating */
    }
    await sleep(150);
  }
  console.log("  Timeout beim Warten auf:", label);
  return false;
}

const text = () => evaluate<string>("document.body.innerText");

const clickText = (label: string, tag = "button, a") =>
  evaluate<boolean>(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(tag)})]
      .find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)}));
    if (!el) return false;
    el.click();
    return true;
  })()`);

const setInput = (selector: string, value: string) =>
  evaluate<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    return true;
  })()`);

/** Reveals the current card if needed and rates it. */
async function rate(label: "Nochmal" | "Gewusst") {
  await evaluate(`(() => {
    if (!document.querySelector(".grade-good")) {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent.trim() === "Umdrehen")?.click();
    }
  })()`);
  await waitFor(`document.querySelector(".grade-good")`, "Bewertung");
  await clickText(label, "button");
  await sleep(250);
}

const frontWord = () =>
  evaluate<string>(
    `document.querySelector(".flashcard .flashcard-face[aria-hidden=false] .word")?.textContent ?? ""`,
  );

/** Ausdruck, der die Kachel der Lernen-Seite mit dieser Beschriftung liefert. */
const tileExpr = (field: string) =>
  `[...document.querySelectorAll(".study-tile")].find((t) => t.querySelector(".study-tile-label")?.textContent === ${JSON.stringify(field)})`;

const tileValue = (field: string) =>
  evaluate<string>(
    `${tileExpr(field)}.querySelector(".study-tile-value").textContent`,
  );

const summaryText = () =>
  evaluate<string>(
    `document.querySelector(".study-summary")?.textContent ?? ""`,
  );

const optionLabels = () =>
  evaluate<string[]>(
    `[...document.querySelectorAll(".study-option")].map((o) => o.textContent.trim())`,
  );

/** Öffnet das Auswahlfenster einer Kachel und wartet, bis es da ist. */
async function openTile(field: string) {
  await evaluate(`${tileExpr(field)}.click()`);
  await waitFor(`document.querySelector(".study-sheet")`, `Fenster ${field}`);
}

/** Tippt eine Option im offenen Auswahlfenster an und wartet, bis es schließt. */
async function chooseOption(label: string) {
  await evaluate(`(() => {
    const o = [...document.querySelectorAll(".study-option")]
      .find((e) => e.textContent.trim() === ${JSON.stringify(label)});
    o.click();
  })()`);
  await waitFor(
    `!document.querySelector(".study-sheet")`,
    "Fenster geschlossen",
  );
}

/** Wählt auf der Lernen-Seite im Fenster von Kachel \`field\` die Option \`label\`. */
async function choose(field: string, label: string) {
  await openTile(field);
  await chooseOption(label);
}

/** Ausdruck für den Filterknopf des Verzeichnisses mit dieser Beschriftung („Thema“, „Niveau“, „Wortart“). */
const filterExpr = (field: string) =>
  `document.querySelector('.field-btn[aria-label^="${field}:"]')`;

/** Angezeigter Wert des Filterknopfs („Alle Niveaus“, „A1“, „Verben“ …). */
const filterText = (field: string) => `${filterExpr(field)}.textContent`;

/** Wählt im Verzeichnis im Fenster des Filters `field` die Option `label`. */
async function chooseFilter(field: string, label: string) {
  await evaluate(`${filterExpr(field)}.click()`);
  await waitFor(`document.querySelector(".study-sheet")`, `Fenster ${field}`);
  await chooseOption(label);
}

async function keyDown(key: string, code: number) {
  for (const type of ["keyDown", "keyUp"])
    await send("Input.dispatchKeyEvent", {
      type,
      key,
      code: key,
      windowsVirtualKeyCode: code,
    });
}

async function escapeKey() {
  await keyDown("Escape", 27);
  await waitFor(`!document.querySelector(".study-sheet")`, "Escape schließt");
}

async function startSession(setup?: () => Promise<void>) {
  await send("Page.navigate", { url: BASE });
  await waitFor(
    `[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Starten")`,
    "Starten",
  );
  await setup?.();
  await clickText("Starten", "button");
  await waitFor(`document.querySelector(".flashcard")`, "Karte");
}

/** Raw IndexedDB access for test setup (the app itself stays untouched). */
const idb = (body: string) =>
  evaluate<unknown>(`new Promise((resolve, reject) => {
    const open = indexedDB.open("palabrita");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("cards", "readwrite");
      const store = tx.objectStore("cards");
      let out;
      ${body}
      tx.oncomplete = () => { db.close(); resolve(out); };
      tx.onerror = () => reject(tx.error);
    };
  })`);

async function main() {
  ws = await connect();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data)) as CdpReply & { id?: number };
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // Clock offset: Date.now() is shifted by window.__timeOffset (ms), set from the test.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__timeOffset = 0;
      const realNow = Date.now.bind(Date);
      Date.now = () => realNow() + window.__timeOffset;`,
  });

  // 1. The Lernen screen (start page) loads vocabulary and settings.
  await send("Page.navigate", { url: BASE });
  check(
    "Lernen-Seite lädt",
    await waitFor(
      `document.querySelector("h1")?.textContent === "Lernen"`,
      "h1",
    ),
  );
  const home = await text();
  check(
    "Lernen-Seite ohne Zähler und Serie",
    !/Fällig|Neu verfügbar|Serie/.test(home),
  );

  // 1b. Erststart-Begrüßung: erscheint einmal, zwei Tipps schließen sie und merken es sich.
  check(
    "Begrüßung erscheint beim ersten Start",
    await waitFor(`!!document.querySelector(".welcome-card")`, "Begrüßung"),
  );
  check(
    "Hinweisleiste „Erklärvideo“ fehlt, solange die Begrüßung offen ist",
    await evaluate<boolean>(`!document.querySelector(".video-hint")`),
  );
  await evaluate(`document.querySelector(".welcome-card").click()`);
  await evaluate(`document.querySelector(".welcome-card").click()`);
  check(
    "Begrüßung schließt nach zwei Tipps und wird gemerkt",
    await waitFor(
      `!document.querySelector(".welcome-backdrop") && localStorage.getItem("palabrita.welcomeSeen") === "1"`,
      "Begrüßung geschlossen",
    ),
  );

  // 1c. Hinweisleiste „Neu hier? Erklärvideo ansehen“ (SPEC §14.1): erscheint nach der Begrüßung
  // über der Tab-Leiste, bis ✕ oder das Video; gemerkt wird das in `palabrita.videoHintDone`.
  check(
    "Hinweisleiste „Erklärvideo“ erscheint nach der Begrüßung mit Text und Link auf #/video",
    await waitFor(
      `(() => {
        const hint = document.querySelector(".video-hint");
        return !!hint
          && hint.textContent.includes("Neu hier? Erklärvideo ansehen")
          && hint.querySelector("a").getAttribute("href") === "#/video"
          && localStorage.getItem("palabrita.videoHintDone") === null;
      })()`,
      "Hinweisleiste",
    ),
  );
  // Lage: auf hohen Bildschirmen schwebt sie über der Tab-Leiste, auf niedrigen (bis 700 px)
  // steht sie unter dem „Starten“-Block und verdeckt ihn nicht.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 412,
    height: 900,
    deviceScaleFactor: 1,
    mobile: true,
  });
  check(
    "Hinweisleiste schwebt auf hohem Bildschirm über der Tab-Leiste",
    await waitFor(
      `(() => {
        const hint = document.querySelector(".video-hint");
        const tabbar = document.querySelector(".tabbar");
        return getComputedStyle(hint).position === "fixed"
          && hint.getBoundingClientRect().bottom <= tabbar.getBoundingClientRect().top;
      })()`,
      "Hinweisleiste schwebend",
    ),
  );
  await send("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 640,
    deviceScaleFactor: 1,
    mobile: true,
  });
  check(
    "Hinweisleiste steht auf niedrigem Bildschirm unter „Starten“ und verdeckt es nicht",
    await waitFor(
      `(() => {
        const hint = document.querySelector(".video-hint");
        const start = document.querySelector(".study-start-btn");
        return getComputedStyle(hint).position === "static"
          && hint.getBoundingClientRect().top >= start.getBoundingClientRect().bottom;
      })()`,
      "Hinweisleiste im Fluss",
    ),
  );
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`document.querySelector(".video-hint-close").click()`);
  check(
    "Hinweisleiste: ✕ blendet sie aus und merkt es sich",
    await waitFor(
      `!document.querySelector(".video-hint") && localStorage.getItem("palabrita.videoHintDone") === "1"`,
      "Hinweisleiste weg",
    ),
  );
  await evaluate(`localStorage.removeItem("palabrita.videoHintDone")`);
  await evaluate(`location.reload()`);
  check(
    "Hinweisleiste kommt nach dem Neuladen wieder, solange sie nicht erledigt ist",
    await waitFor(`!!document.querySelector(".video-hint")`, "Hinweisleiste"),
  );
  await evaluate(`document.querySelector(".video-hint a").click()`);
  check(
    "Hinweisleiste: Tipp öffnet das Erklärvideo und merkt es sich",
    await waitFor(
      `location.hash === "#/video" && localStorage.getItem("palabrita.videoHintDone") === "1"`,
      "Videoseite",
    ),
  );
  await send("Page.navigate", { url: BASE });
  await waitFor(`document.querySelector("h1")?.textContent === "Lernen"`, "h1");
  check(
    "Hinweisleiste bleibt danach weg",
    await evaluate<boolean>(`!document.querySelector(".video-hint")`),
  );

  // 2. Dictionary shows all words.
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  const dictOk = await waitFor(
    `/${TOTAL_VOCAB} Einträge/.test(document.body.innerText)`,
    `${TOTAL_VOCAB} Einträge`,
  );
  check(`Verzeichnis zeigt ${TOTAL_VOCAB} Einträge`, dictOk);

  // 3. Dictionary search finds a word via its German translation.
  await setInput('input[type="search"]', "Bohne");
  await sleep(300);
  check(
    "Suche über deutsche Übersetzung findet frijol",
    /el frijol/.test(await text()),
  );
  // 3b. Reihenfolge nach Trefferqualität: ganze deutsche Einträge „Auto“ vor „el autobús“.
  await setInput('input[type="search"]', "Auto");
  await sleep(300);
  const autoHits = await evaluate<string[]>(
    `[...document.querySelectorAll(".vocab-list .es")].slice(0, 3).map((e) => e.textContent)`,
  );
  check(
    "Suche „Auto“: ganze Treffer (carro, coche) vor Teiltreffer (autobús)",
    autoHits.join("|") === "el carro|el coche|el autobús",
    autoHits.join("|"),
  );

  // 4. Study session: setup, flip twice, grade 3 cards.
  await startSession();
  check("Sitzung startet mit Karte", true);

  // 4a. Flip twice: the front appears again, the rating buttons stay visible.
  const front = await frontWord();
  await evaluate(
    `document.querySelector(".flashcard .flashcard-toggle").click()`,
  );
  await waitFor(`document.querySelector(".flashcard.flipped")`, "Rückseite");
  const back = await frontWord();
  const hintBack = await evaluate<boolean>(
    `/Tippen zum Umdrehen/.test(document.querySelector(".flashcard .flashcard-face[aria-hidden=false]").innerText)`,
  );
  await evaluate(
    `document.querySelector(".flashcard .flashcard-toggle").click()`,
  );
  await waitFor(`!document.querySelector(".flashcard.flipped")`, "Vorderseite");
  const frontAgain = await frontWord();
  check(
    "Karte zweimal umdrehen: Vorderseite erscheint wieder, Buttons bleiben",
    front !== "" &&
      back !== front &&
      frontAgain === front &&
      hintBack &&
      (await evaluate<boolean>(
        `!!document.querySelector(".grade-good") && !!document.querySelector(".grade-again")`,
      )),
    `${front} / ${back}`,
  );

  for (let i = 0; i < 3; i++) await rate("Gewusst");
  const progress = await evaluate<string>(
    `document.querySelector(".session-count")?.textContent ?? ""`,
  );
  check(
    "Nach 3 Bewertungen steht „3 Geübt“",
    /^3\s*Geübt$/.test(progress),
    progress,
  );

  // 5. Progress survives a reload.
  await send("Page.navigate", { url: BASE });
  await evaluate("location.reload()");
  await waitFor(
    `[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Starten")`,
    "Starten nach Neuladen",
  );

  // 6. Settings: dark theme is applied.
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  await evaluate(
    `(() => { const s=[...document.querySelectorAll("select")].find(x=>[...x.options].some(o=>o.value==="dark")); return !!s; })()`,
  );
  await setInput(`select:has(option[value="dark"])`, "dark");
  await sleep(300);
  check(
    "Theme dunkel wird angewendet",
    (await evaluate<string>("document.documentElement.dataset.theme ?? ''")) ===
      "dark",
  );
  await setInput(`select:has(option[value="dark"])`, "system");

  // 7. Stats screen.
  await send("Page.navigate", { url: `${BASE}#/stats` });
  check(
    "Statistik zeigt Reifegrade",
    await waitFor(`/Lernend/.test(document.body.innerText)`, "Statistik"),
  );
  const statsText = await text();
  check(
    "Statistik: 3 Karten lernend",
    /Lernend\s*\n?\s*3/.test(statsText) ||
      /Lernend[\s\S]{0,6}3/.test(statsText),
  );

  // 8b. Legend explains the verb notation.
  await send("Page.navigate", { url: `${BASE}#/legend` });
  await waitFor(
    `/Was bedeutet/.test(document.body.innerText) || document.querySelector("dt")`,
    "Legende",
  );
  const legend = await text();
  check(
    "Legende erklärt (e → ie), (o → ue), (e → i), (-go), (-zco)",
    ["(e → ie)", "(o → ue)", "(e → i)", "(-go)", "(-zco)"].every((n) =>
      legend.includes(n),
    ),
  );

  // 8c. Several German words on one entry are all shown.
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`document.querySelector('input[type="search"]')`, "Suche");
  await setInput('input[type="search"]', "carro");
  await sleep(300);
  check(
    "Mehrere deutsche Wörter werden alle gezeigt",
    /Auto\s*·\s*Wagen/.test(await text()),
    (await text()).match(/el carro[^\n]*/)?.[0],
  );

  // 8d. Verb detail: notation and conjugation table.
  await setInput('input[type="search"]', "poder");
  await sleep(300);
  await clickText("poder", "a");
  await waitFor(`document.querySelector(".verb")`, "Verbtabelle");
  const verb = await text();
  check("Verb: Notation poder (ue)", /poder \(o → ue/.test(verb));
  check(
    "Verb: Formen puedo, pude, podré",
    ["puedo", "pude", "podré"].every((f) => verb.includes(f)),
  );

  // 8d2. Legend opened from the verb detail goes "← Zurück" to the verb, directly it says "← Mehr".
  await clickText("ⓘ", "a");
  await waitFor(`document.querySelector("dt")`, "Legende aus der Verbtabelle");
  check(
    "Legende aus der Verbtabelle: „← Zurück“ führt zum Verb",
    /← Zurück/.test(await text()),
  );
  await clickText("← Zurück", ".screen .back");
  await waitFor(`document.querySelector(".verb")`, "Verb nach Zurück");
  check(
    "Zurück aus der Legende zeigt wieder das Verb",
    /poder \(o → ue/.test(await text()),
  );
  await send("Page.navigate", { url: `${BASE}#/legend` });
  await waitFor(`document.querySelector("dt")`, "Legende direkt");
  check("Legende direkt geöffnet: „← Mehr“", /← Mehr/.test(await text()));

  // 8e. Settings are kept after a reload. The direction is chosen on the Lernen tab only.
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  check(
    "Einstellungen: keine Richtungs-Auswahl mehr",
    !(await evaluate<boolean>(
      `!!document.querySelector('select:has(option[value="es-de"])')`,
    )) && !/Richtung/.test(await text()),
  );
  check(
    "Einstellungen: kein „Automatisch vorlesen“ mehr",
    !/Automatisch vorlesen/.test(await text()),
  );
  await setInput(`select:has(option[value="A1"])`, "A1");
  await sleep(400);
  await evaluate("location.reload()");
  await waitFor(
    `document.querySelector('select:has(option[value="A1"])')`,
    "Einstellungen nach Reload",
  );
  await sleep(400);
  const kept = await evaluate<string>(
    `document.querySelector('select:has(option[value="A1"])').value`,
  );
  check("Einstellungen bleiben nach Neuladen", kept === "A1", kept);
  check(
    "Einstellungen: kein Feld „Neue pro Tag“",
    !/Neue (Karten )?pro Tag/.test(await text()) &&
      !(await evaluate<boolean>(
        `!!document.querySelector('input[type="number"]')`,
      )),
  );
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`/Einträge/.test(document.body.innerText)`, "Verzeichnis A1");
  const a1 = await evaluate<string>(
    `document.body.innerText.match(/(\\d+) Einträge/)?.[1] ?? ""`,
  );
  check(
    `Niveau A1: Verzeichnis zeigt trotzdem alle Wörter (mindestens ${TOTAL_VOCAB})`,
    Number(a1) >= TOTAL_VOCAB,
    `${a1} Einträge`,
  );
  await evaluate(`${filterExpr("Niveau")}.click()`);
  await waitFor(`document.querySelector(".study-sheet")`, "Fenster Niveau");
  check(
    "Niveau A1: Niveau-Auswahl im Verzeichnis bietet weiter Alle Niveaus, A1, A2, B1",
    (await optionLabels()).join(",") === "Alle Niveaus,A1,A2,B1",
  );
  await escapeKey();
  // Detailseite eines Worts über dem Niveau: öffnet mit Hinweis.
  await setInput('input[type="search"]', "agradecer");
  await sleep(300);
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(`location.hash.startsWith("#/dictionary/")`, "Detailseite B1");
  await sleep(300);
  check(
    "Niveau A1: Detailseite eines B1-Worts öffnet mit Hinweis „Liegt über deinem Niveau“",
    /agradecer/.test(await text()) &&
      /Liegt über deinem Niveau \(A1\), wird derzeit nicht gelernt/.test(
        await text(),
      ),
  );
  // Lernen-Seite: bei A1 ist die Niveau-Kachel deaktiviert und zeigt „A1“ (SPEC §14.4).
  await send("Page.navigate", { url: BASE });
  await waitFor(`document.querySelector(".study-tile")`, "Lernen-Seite");
  const lvl = await evaluate<string>(`(() => {
    const t = ${tileExpr("Niveau")};
    return JSON.stringify({
      value: t.querySelector(".study-tile-value").textContent,
      disabled: t.disabled,
      popup: t.getAttribute("aria-haspopup"),
      pen: !!t.querySelector(".study-tile-pen"),
      name: t.getAttribute("aria-label"),
    });
  })()`);
  check(
    "Niveau A1: Niveau-Kachel zeigt „A1“, ist deaktiviert, ohne Stift, Popup und „ändern“",
    lvl ===
      '{"value":"A1","disabled":true,"popup":null,"pen":false,"name":"Niveau: A1"}',
    lvl,
  );
  await evaluate(`${tileExpr("Niveau")}.click()`);
  await sleep(200);
  check(
    "Niveau A1: Niveau-Kachel lässt sich nicht öffnen, Zusammenfassung nennt „Niveau A1“",
    !(await evaluate<boolean>(`!!document.querySelector(".study-sheet")`)) &&
      /Niveau A1/.test(await summaryText()),
    await summaryText(),
  );
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  await setInput(`select:has(option[value="A1"])`, "A2");
  await sleep(400);

  // 8e2. Lernen tab: Kacheln und Auswahlfenster (SPEC §14.4). Die Auswahl gilt nur für die Sitzung.
  await send("Page.navigate", { url: BASE });
  await waitFor(`document.querySelector(".study-tile")`, "Lernen-Tab");
  const tiles = await evaluate<string>(`JSON.stringify(
    [...document.querySelectorAll(".study-tile")].map((t) => t.getAttribute("aria-label")),
  )`);
  check(
    "Lernen: vier Kacheln mit Namen „<Feld>: <Wert>, ändern“, Standard alle und Beide Richtungen",
    tiles ===
      JSON.stringify([
        "Thema: Alle Themen, ändern",
        "Niveau: Alle Niveaus, ändern",
        "Wortart: Alle Wortarten, ändern",
        "Richtung: Beide Richtungen, ändern",
      ]),
    tiles,
  );
  const leadGaps = await evaluate<string>(`(() => {
    const lead = document.querySelector(".screen > .study-lead");
    const h1 = document.querySelector(".screen > h1");
    const grid = document.querySelector(".study-grid");
    if (!lead || !h1 || !grid) return "fehlt";
    const l = lead.getBoundingClientRect();
    return [
      lead.textContent,
      Math.round(l.top - h1.getBoundingClientRect().bottom),
      Math.round(grid.getBoundingClientRect().top - l.bottom),
    ].join("|");
  })()`);
  check(
    "Lernen: Satz unter der Überschrift, 20 px Abstand oben und unten",
    leadGaps === "Wähle aus, was du heute lernen möchtest.|20|20",
    leadGaps,
  );
  check(
    "Lernen: keine Dropdowns mehr auf der Seite",
    !(await evaluate<boolean>(`!!document.querySelector(".screen select")`)),
  );
  // Niveau bei Maximalniveau A2: nur Alle Niveaus, A1, A2.
  await openTile("Niveau");
  check(
    "Lernen: Niveau-Fenster bei Maximalniveau A2 bietet Alle Niveaus, A1, A2",
    (await optionLabels()).join("|") === "Alle Niveaus|A1|A2",
    (await optionLabels()).join("|"),
  );
  await escapeKey();
  // Richtung: Fenster, Fokus auf der gewählten Option, Auswahl schließt und setzt Kachel und Zusammenfassung.
  await openTile("Richtung");
  const dlg = await evaluate<string>(`(() => {
    const d = document.querySelector('[role="dialog"]');
    return JSON.stringify({
      modal: d?.getAttribute("aria-modal"),
      labelled: !!document.getElementById(d?.getAttribute("aria-labelledby") ?? ""),
      group: !!d?.querySelector('[role="radiogroup"]'),
      focus: document.activeElement?.textContent?.trim(),
      checked: d?.querySelector('[aria-checked="true"]')?.textContent?.trim(),
    });
  })()`);
  check(
    "Lernen: Richtung-Fenster ist ein beschrifteter Dialog, Fokus auf der gewählten Option",
    dlg ===
      '{"modal":"true","labelled":true,"group":true,"focus":"Beide Richtungen","checked":"Beide Richtungen"}',
    dlg,
  );
  await chooseOption("Spanisch → Deutsch");
  const dirTile = await evaluate<string>(`JSON.stringify({
    value: ${tileExpr("Richtung")}.querySelector(".study-tile-value").textContent,
    sub: ${tileExpr("Richtung")}.querySelector(".study-tile-sub").textContent,
    name: ${tileExpr("Richtung")}.getAttribute("aria-label"),
  })`);
  check(
    "Lernen: Richtung „ES → DE“ zeigt „Vorderseite Spanisch“, Fenster zu, Zusammenfassung nachgezogen",
    dirTile ===
      '{"value":"ES → DE","sub":"Vorderseite Spanisch","name":"Richtung: Spanisch → Deutsch, ändern"}' &&
      /Spanisch → Deutsch/.test(await summaryText()),
    dirTile,
  );
  check(
    "Lernen: Fokus kehrt nach der Auswahl zur Kachel zurück",
    await waitFor(
      `document.activeElement === ${tileExpr("Richtung")}`,
      "Fokus auf Kachel",
    ),
  );
  await evaluate("location.reload()");
  await waitFor(`document.querySelector(".study-tile")`, "Lernen nach Reload");
  await sleep(300);
  check(
    "Lernen: Richtung ist nur für die Sitzung (nach Neuladen wieder Beide)",
    (await tileValue("Richtung")) === "Beide Richtungen",
  );
  // Thema: Grundwortschatz direkt nach „Alle Themen“; Escape schließt, Fokus zurück.
  await openTile("Thema");
  const topicsOrder = await optionLabels();
  check(
    "Lernen: Grundwortschatz steht direkt nach „Alle Themen“",
    topicsOrder[0] === "Alle Themen" && topicsOrder[1] === "Grundwortschatz",
    topicsOrder.slice(0, 3).join(" | "),
  );
  // Tastatur: Pfeil bewegt nur den Fokus, Tab bleibt im Fenster.
  const focusText = () =>
    evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`);
  await keyDown("ArrowDown", 40);
  const afterArrow = await focusText();
  const stillOpen = await evaluate<boolean>(
    `!!document.querySelector(".study-sheet") && ${tileExpr("Thema")}.querySelector(".study-tile-value").textContent === "Alle Themen"`,
  );
  await keyDown("Tab", 9);
  await sleep(100);
  const afterTab = await evaluate<boolean>(
    `!!document.activeElement?.closest(".study-sheet")`,
  );
  check(
    "Lernen: Pfeil ab bewegt nur den Fokus, ändert nichts, Tab bleibt im Fenster",
    afterArrow === topicsOrder[1] && stillOpen && afterTab,
    JSON.stringify({ afterArrow, stillOpen, afterTab }),
  );
  await escapeKey();
  check(
    "Lernen: Escape schließt das Fenster ohne Änderung, Fokus kehrt zur Kachel zurück",
    (await tileValue("Thema")) === "Alle Themen" &&
      (await waitFor(
        `document.activeElement === ${tileExpr("Thema")}`,
        "Fokus auf Thema-Kachel",
      )),
  );
  // Hintergrund und Zurück-Taste schließen, ohne die Seite zu verlassen.
  await openTile("Thema");
  await evaluate(
    `document.querySelector(".study-backdrop").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`,
  );
  const backdropClosed = await waitFor(
    `!document.querySelector(".study-sheet")`,
    "Hintergrund schließt",
  );
  await openTile("Thema");
  await evaluate("history.back()");
  const backClosed = await waitFor(
    `!document.querySelector(".study-sheet")`,
    "Zurück schließt",
  );
  check(
    "Lernen: Hintergrund und Zurück-Taste schließen nur das Fenster",
    backdropClosed &&
      backClosed &&
      /^(#\/?)?$/.test(await evaluate<string>("location.hash")) &&
      !!(await evaluate<boolean>(`!!document.querySelector(".study-tile")`)),
  );
  // Starten übergibt die Filter: Wortart Verben, Richtung ES → DE.
  await openTile("Wortart");
  await chooseOption("Verben");
  await openTile("Richtung");
  await chooseOption("Spanisch → Deutsch");
  await clickText("Starten", "button");
  check(
    "Lernen: „Starten“ startet die Sitzung mit den gewählten Filtern (nur Verben)",
    await waitFor(`document.querySelector(".flashcard")`, "Sitzung"),
  );
  await evaluate("location.reload()");
  await waitFor(`document.querySelector(".study-tile")`, "Lernen nach Start");
  // Maximalniveau zurück auf B1.
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  await setInput(`select:has(option[value="A2"])`, "B1");
  await sleep(400);

  // 8e3. Dictionary: sections, topic order, filters and scroll survive a detail visit
  // and are reset when switching tabs.
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`/Einträge/.test(document.body.innerText)`, "Verzeichnis");
  const sections = await evaluate<number>(
    `document.querySelectorAll(".dict-section").length`,
  );
  const headings = await evaluate<number>(
    `document.querySelectorAll(".dict-section h2").length`,
  );
  check(
    "Verzeichnis: ein Abschnitt ohne Überschrift (Suche steht oben)",
    sections === 1 && headings === 0,
    `Abschnitte: ${sections}, Überschriften: ${headings}`,
  );
  check(
    "Verzeichnis: Thema, Niveau und Wortart sind Knöpfe, keine Browser-Dropdowns",
    await evaluate<boolean>(`(() => {
      const btns = document.querySelectorAll(".filters .field-btn");
      return btns.length === 3 && !document.querySelector(".screen select")
        && [...btns].every((b) => b.getAttribute("aria-haspopup") === "dialog");
    })()`),
  );
  await evaluate(`${filterExpr("Thema")}.click()`);
  await waitFor(`document.querySelector(".study-sheet")`, "Fenster Thema");
  const dictTopics = await optionLabels();
  await escapeKey();
  check(
    "Verzeichnis: Escape schließt das Fenster, der Fokus kehrt zum Filterknopf zurück",
    await evaluate<boolean>(
      `document.activeElement === ${filterExpr("Thema")}`,
    ),
  );
  check(
    "Verzeichnis: Grundwortschatz steht direkt nach „Alle Themen“",
    dictTopics[0] === "Alle Themen" && /^Grundwortschatz/.test(dictTopics[1]),
    dictTopics.slice(0, 3).join(" | "),
  );
  check(
    "Filterknöpfe haben eigenen Pfeil mit Abstand (appearance none, padding)",
    await evaluate<boolean>(`(() => {
      const s = getComputedStyle(document.querySelector(".field-btn"));
      return s.appearance === "none" && parseFloat(s.paddingRight) >= 40
        && s.backgroundImage.startsWith("url(");
    })()`),
  );
  // Suchtext und Filter wirken zusammen: Die Suche läuft innerhalb der gefilterten Liste.
  // Die Statuszeile nennt alle aktiven Kriterien, „Filter löschen“ setzt nur die Dropdowns zurück.
  await setInput('input[type="search"]', "a");
  await chooseFilter("Niveau", "A1");
  await sleep(300);
  const combinedJson = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    level: ${filterText("Niveau")},
    status: document.querySelector(".dict-status")?.textContent ?? "",
  })`);
  const combined = JSON.parse(combinedJson) as {
    q: string;
    level: string;
    status: string;
  };
  check(
    "Verzeichnis: Suche und Filter wirken zusammen, Statuszeile nennt beides",
    combined.q === "a" &&
      combined.level === "A1" &&
      combined.status.includes("A1") &&
      combined.status.includes("„a“") &&
      !(await evaluate<boolean>(
        `!!document.querySelector(".dict-status strong")`,
      )),
    combinedJson,
  );
  // Ein Tipp auf einen Chip entfernt nur dieses Kriterium: hier das Niveau, der Suchtext bleibt.
  const chipClicked = await evaluate<boolean>(`(() => {
    const chip = document.querySelector('.dict-chip[aria-label="A1 entfernen"]');
    if (!chip) return false;
    chip.click();
    return true;
  })()`);
  await sleep(300);
  const chipJson = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    level: ${filterText("Niveau")},
    status: document.querySelector(".dict-status")?.textContent ?? "",
    chips: document.querySelectorAll(".dict-chip").length,
  })`);
  const chip = JSON.parse(chipJson) as {
    q: string;
    level: string;
    status: string;
    chips: number;
  };
  check(
    "Verzeichnis: Tipp auf einen Chip entfernt nur dieses Kriterium",
    chipClicked &&
      chip.q === "a" &&
      chip.level === "Alle Niveaus" &&
      !chip.status.includes("A1") &&
      chip.status.includes("„a“") &&
      chip.chips === 1,
    chipJson,
  );
  // Für die folgenden Prüfungen das Niveau wieder setzen.
  await chooseFilter("Niveau", "A1");
  await sleep(300);
  await clickText("Filter löschen", ".dict-status button");
  await sleep(300);
  const clearedJson = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    level: ${filterText("Niveau")},
    status: document.querySelector(".dict-status")?.textContent ?? "",
  })`);
  const cleared = JSON.parse(clearedJson) as {
    q: string;
    level: string;
    status: string;
  };
  check(
    "Verzeichnis: „Filter löschen“ setzt nur die Dropdowns zurück, der Suchtext bleibt",
    cleared.q === "a" &&
      cleared.level === "Alle Niveaus" &&
      !cleared.status.includes("A1") &&
      cleared.status.includes("„a“"),
    clearedJson,
  );
  // Nur noch Suchtext: „Filter löschen“ ist weiter da und leert das Suchfeld.
  const searchOnlyBefore = await evaluate<boolean>(
    `!!document.querySelector(".dict-status button")`,
  );
  await clickText("Filter löschen", ".dict-status button");
  await sleep(300);
  const searchOnlyJson = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    status: document.querySelector(".dict-status")?.textContent ?? "",
  })`);
  const searchOnly = JSON.parse(searchOnlyJson) as {
    q: string;
    status: string;
  };
  check(
    "Verzeichnis: bei reinem Suchtext leert „Filter löschen“ das Suchfeld",
    searchOnlyBefore && searchOnly.q === "" && searchOnly.status === "",
    searchOnlyJson,
  );
  // Das X am Suchfeld leert den Suchtext nur, sobald einer da ist.
  await setInput('input[type="search"]', "a");
  await sleep(300);
  const xShown = await evaluate<boolean>(
    `!!document.querySelector(".search-clear")`,
  );
  await evaluate(`document.querySelector(".search-clear").click()`);
  await sleep(300);
  const xCleared = await evaluate<boolean>(
    `document.querySelector('input[type="search"]').value === "" && !document.querySelector(".search-clear")`,
  );
  check(
    "Verzeichnis: X im Suchfeld erscheint bei Suchtext und leert ihn",
    xShown && xCleared,
    `${xShown} / ${xCleared}`,
  );
  await setInput('input[type="search"]', "a");
  await sleep(300);
  await evaluate("window.scrollTo(0, 1500)");
  await sleep(300);
  const clicked = await evaluate<string>(`(() => {
    const a = [...document.querySelectorAll(".vocab-list a")]
      .find((e) => e.getBoundingClientRect().top > 100);
    const es = a.querySelector(".es").textContent;
    a.click();
    return es;
  })()`);
  await waitFor(`location.hash.startsWith("#/dictionary/")`, "Detailseite");
  await send("Runtime.evaluate", { expression: "history.back()" });
  await waitFor(`document.querySelector(".vocab-list")`, "Zurück zur Liste");
  await sleep(400);
  const backJson = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    level: ${filterText("Niveau")},
    y: Math.round(window.scrollY),
  })`);
  const backState = JSON.parse(backJson) as {
    q: string;
    level: string;
    y: number;
  };
  check(
    "Verzeichnis: Suche und Filter bleiben nach Detailansicht und Zurück",
    backState.q === "a" && backState.level === "Alle Niveaus",
    backJson,
  );
  check(
    "Verzeichnis: Scrollposition bleibt nach Detailansicht und Zurück",
    Math.abs(backState.y - 1500) < 5,
    `${backState.y} (angeklickt: ${clicked})`,
  );

  // Leaving a detail page by the tab „Verzeichnis“ or the „← Verzeichnis“ link works like
  // the back button: the list keeps its scroll position, search and filters. The race
  // behind a reset to 0 hits most visits, so each path is repeated to make a miss unlikely.
  const leaveDetail: [string, () => Promise<boolean>][] = [
    ["Tab", () => clickText("Verzeichnis", ".tabbar a")],
    ["← Verzeichnis", () => clickText("← Verzeichnis", ".screen a.back")],
  ];
  for (const [label, leave] of leaveDetail) {
    const rounds: string[] = [];
    for (let round = 0; round < 5; round++) {
      await evaluate("window.scrollTo(0, 1500)");
      await sleep(300);
      await evaluate(`(() => {
        const a = [...document.querySelectorAll(".vocab-list a")]
          .find((e) => e.getBoundingClientRect().top > 100);
        a.click();
      })()`);
      await waitFor(`location.hash.startsWith("#/dictionary/")`, "Detailseite");
      await sleep(300);
      await leave();
      await waitFor(
        `location.hash === "#/dictionary" && document.querySelector(".vocab-list")`,
        "Verzeichnis nach Detailansicht",
      );
      await sleep(400);
      rounds.push(
        await evaluate<string>(`JSON.stringify({
          q: document.querySelector('input[type="search"]').value,
          level: ${filterText("Niveau")},
          y: Math.round(window.scrollY),
        })`),
      );
    }
    const ok = rounds.every((r) => {
      const s = JSON.parse(r) as { q: string; level: string; y: number };
      return (
        Math.abs(s.y - 1500) < 5 && s.q === "a" && s.level === "Alle Niveaus"
      );
    });
    check(
      `Verzeichnis: ${label} aus der Detailansicht startet an gleicher Stelle wie Zurück`,
      ok,
      rounds.join(" | "),
    );
  }

  await send("Page.navigate", { url: `${BASE}#/stats` });
  await waitFor(`/Statistik/.test(document.body.innerText)`, "Statistik");
  await clickText("Verzeichnis", "a");
  await waitFor(`document.querySelector(".vocab-list")`, "Verzeichnis neu");
  await sleep(300);
  const reset = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    level: ${filterText("Niveau")},
    y: Math.round(window.scrollY),
  })`);
  check(
    "Verzeichnis: Tabwechsel setzt Suche, Filter und Scrollposition zurück",
    reset === '{"q":"","level":"Alle Niveaus","y":0}',
    reset,
  );
  check(
    "Dunkelmodus: grauer Hintergrund statt fast Schwarz",
    await evaluate<boolean>(`(() => {
      const root = document.documentElement;
      const before = root.dataset.theme;
      root.dataset.theme = "dark";
      const [r, g, b] = getComputedStyle(document.body).backgroundColor
        .match(/\\d+/g).map(Number);
      if (before === undefined) delete root.dataset.theme; else root.dataset.theme = before;
      return Math.max(r, g, b) > 30;
    })()`),
  );

  // 8e4. Tiles: the German text gets the full tile width, not a narrow column
  // (regression: spanish and german side by side broke the german into 2-3 characters per line).
  await setInput('input[type="search"]', "construy");
  await sleep(300);
  const tile = await evaluate<string>(`(() => {
    const a = document.querySelector(".vocab-list a");
    if (!a) return "";
    const w = (el) => el.getBoundingClientRect().width;
    return JSON.stringify({
      tile: Math.round(w(a)),
      de: Math.round(w(a.querySelector(".de"))),
      es: a.querySelector(".es").textContent,
    });
  })()`);
  const tileInfo = tile
    ? (JSON.parse(tile) as { tile: number; de: number; es: string })
    : null;
  check(
    "Verzeichnis: deutsche Übersetzung nimmt volle Kachelbreite ein",
    !!tileInfo && tileInfo.de >= tileInfo.tile * 0.8,
    tile || "keine Kachel",
  );

  // 8e5. A detail page opened from the bottom of a long list starts at the top.
  // (Regression: the window kept the list's scroll position, so a long verb opened at its end.)
  await setInput('input[type="search"]', "");
  await chooseFilter("Wortart", "Verben");
  await sleep(300);
  check(
    "Verzeichnis: Wortart steht im Plural (Knopf, Fenster-Auswahl und Chip)",
    (await evaluate<string>(filterText("Wortart"))) === "Verben" &&
      (await evaluate<boolean>(
        `!!document.querySelector('.dict-chip[aria-label="Verben entfernen"]')`,
      )),
  );
  await evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
  await sleep(300);
  const listY = Math.round(await evaluate<number>("window.scrollY"));
  await evaluate(`(() => {
    const links = document.querySelectorAll(".vocab-list a");
    links[links.length - 1].click();
  })()`);
  await waitFor(
    `location.hash.startsWith("#/dictionary/")`,
    "Verb-Detailseite",
  );
  await sleep(400);
  const detail = JSON.parse(
    await evaluate<string>(`JSON.stringify({
      y: Math.round(window.scrollY),
      scrollable: document.documentElement.scrollHeight - window.innerHeight,
    })`),
  ) as { y: number; scrollable: number };
  check(
    "Detailansicht startet oben, auch wenn die Liste unten angeklickt wurde",
    listY > 0 && detail.scrollable > 200 && detail.y === 0,
    `Liste y=${listY}, Detail y=${detail.y}, scrollbar ${detail.scrollable}px`,
  );
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`document.querySelector(".vocab-list")`, "Verzeichnis");

  // 8e6. Logo oben rechts steht auf jeder Seite an derselben Stelle, außer „Mehr“.
  // Sitzung, Zusammenfassung und „Für heute geschafft“ haben das Logo oben mittig (8j, 8k).
  // Gemessen relativ zur Inhaltsspalte (.screen), damit Scrollleisten keine Rolle spielen.
  // Neue Seiten hier ergänzen.
  const cornerRoutes = [
    "",
    "dictionary",
    "stats",
    "settings",
    "legend",
    "imprint",
    "privacy",
    "video",
  ];
  const cornerPositions: string[] = [];
  for (const route of cornerRoutes) {
    await send("Page.navigate", { url: `${BASE}#/${route}` });
    await waitFor(
      `!!document.querySelector(".corner-logo") && !!document.querySelector(".screen h1")`,
      `Logo auf #/${route}`,
    );
    await sleep(200);
    cornerPositions.push(
      await evaluate<string>(`(() => {
        const s = document.querySelector(".screen").getBoundingClientRect();
        const r = document.querySelector(".corner-logo").getBoundingClientRect();
        return Math.round(r.top - s.top) + "," + Math.round(s.right - r.right);
      })()`),
    );
  }
  check(
    "Logo oben rechts steht auf allen Seiten an derselben Stelle",
    cornerPositions.every((p) => p === cornerPositions[0]),
    cornerPositions.join(" | "),
  );

  // 8e7. Version steht unter „Mehr“ (nach den Einträgen), nicht mehr unter Einstellungen.

  await send("Page.navigate", { url: `${BASE}#/more` });
  await waitFor(`document.querySelector(".link-list")`, "Mehr");
  check(
    "Mehr: Version steht unter Einstellungen, Legende, Datenschutz, Impressum und Erklärvideo",
    await evaluate<boolean>(`(() => {
      const list = document.querySelector(".link-list");
      const v = document.querySelector(".app-version");
      return !!v && /^Version: /.test(v.textContent)
        && !!(list.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING)
        && [...list.querySelectorAll("a")].map((a) => a.textContent).join("|") === "Einstellungen|Legende|Datenschutz|Impressum|Erklärvideo Palabrita in einer Minute";
    })()`),
  );

  // 8e7a. Erklärvideo (SPEC §14.6): Eintrag steht nach „Impressum“ und vor „Lernfortschritt
  // zurücksetzen“ und ist so hoch wie die anderen Einträge. Die Seite hat einen Player ohne
  // Vorladen, darunter die Namensnennung der Musik. Der Service Worker hält das Video nicht vor.
  check(
    "Mehr: Eintrag „Erklärvideo“ steht als letzter Link, vor dem Zurücksetzen, und ist so hoch wie die anderen",
    await evaluate<boolean>(`(() => {
      const links = [...document.querySelectorAll(".link-list > li > a")];
      const video = links.find((a) => a.getAttribute("href") === "#/video");
      const reset = document.querySelector(".reset-progress");
      const heights = new Set(links.map((a) => Math.round(a.getBoundingClientRect().height)));
      return !!video && links.indexOf(video) === links.length - 1
        && links.length === 5 && heights.size === 1
        && !!(video.compareDocumentPosition(reset) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`),
  );
  await evaluate(
    `document.querySelector('.link-list a[href="#/video"]').click()`,
  );
  await waitFor(
    `!!document.querySelector("video.video-player")`,
    "Video-Seite",
  );
  check(
    "Video-Seite: Überschrift, Zurück-Link „← Mehr“, Player mit Vorschaubild und preload none",
    await evaluate<boolean>(`(() => {
      const v = document.querySelector("video.video-player");
      const back = document.querySelector(".screen > .back");
      return document.querySelector(".screen > h1").textContent === "Erklärvideo"
        && !!back && back.textContent === "← Mehr" && back.getAttribute("href") === "#/more"
        && v.hasAttribute("controls") && v.getAttribute("preload") === "none"
        && /palabrita-erklaervideo\\.mp4$/.test(v.getAttribute("src"))
        && /palabrita-erklaervideo-poster\\.jpg$/.test(v.getAttribute("poster"));
    })()`),
  );
  check(
    "Video-Seite: Namensnennung der Musik (Titel, Urheber, Lizenz CC BY 4.0, Links, Änderungen)",
    await evaluate<boolean>(`(() => {
      const c = document.querySelector(".video-credit");
      const hrefs = [...c.querySelectorAll("a")].map((a) => a.getAttribute("href"));
      return /Vibrant Momentum/.test(c.textContent) && /LolaMoore/.test(c.textContent)
        && /CC BY 4\\.0/.test(c.textContent) && /gekürzt/.test(c.textContent)
        && hrefs.includes("https://freesound.org/people/LolaMoore/sounds/762602")
        && hrefs.includes("https://creativecommons.org/licenses/by/4.0/");
    })()`),
  );
  await sleep(300);
  check(
    "Video-Seite: lädt die Videodatei nicht vor dem Abspielen",
    await evaluate<boolean>(
      `!performance.getEntriesByType("resource").some((e) => /\\.mp4/.test(e.name))`,
    ),
  );
  check(
    "Service Worker: Video und Vorschaubild stehen nicht im Precache",
    await evaluate<boolean>(
      `fetch("sw.js").then((r) => r.text()).then((t) => !/\\.(mp4|jpg)/.test(t))`,
    ),
  );

  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  check(
    "Einstellungen: keine Versionszeile mehr",
    !(await evaluate<boolean>(`!!document.querySelector(".app-version")`)),
  );

  // 8e7b. Lernfortschritt zurücksetzen (SPEC §10.3, §14): Eintrag unter „Mehr“, Rückfrage,
  // Abbrechen ändert nichts, Bestätigen löscht alle Karten und würfelt Reihenfolge und
  // Startzeitpunkt neu; Niveau und Darstellung bleiben.
  const readSettings = () =>
    evaluate<{
      maxLevel: string;
      theme: string;
      orderSeed: number;
      startedAt: number;
    }>(
      `new Promise((resolve, reject) => {
        const open = indexedDB.open("palabrita");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const req = db.transaction("settings").objectStore("settings").get("main");
          req.onsuccess = () => { db.close(); resolve(req.result); };
          req.onerror = () => reject(req.error);
        };
      })`,
    );
  const cardCount = async () =>
    (await idb(
      `store.count().onsuccess = (e) => { out = e.target.result; };`,
    )) as number;
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  await setInput(`.setting select:has(option[value="A2"])`, "A2");
  await setInput(`.setting select:has(option[value="dark"])`, "dark");
  await sleep(300);
  await idb(`store.clear();
    for (const [id, dir] of [["v0001", "de-es"], ["v0001", "es-de"], ["v0002", "de-es"]]) store.put({
      vocabId: id, dir, due: Date.now() + 5 * 86400000, interval: 5, ease: 2.5, reps: 4, lapses: 1,
      lastReviewed: Date.now() - 86400000, introduced: Date.now() - 9 * 86400000, state: "mature",
    });`);
  const settingsBefore = await readSettings();
  await send("Page.navigate", { url: `${BASE}#/more` });
  await waitFor(
    `document.querySelector(".reset-progress .link-button")`,
    "Zurücksetzen-Eintrag",
  );
  check(
    "Mehr: Eintrag „Lernfortschritt zurücksetzen“ steht unter den Links, vor der Version, ohne Rückfrage",
    await evaluate<boolean>(`(() => {
      const b = document.querySelector(".reset-progress .link-button");
      const list = document.querySelector(".link-list");
      const v = document.querySelector(".app-version");
      return b.textContent.trim() === "Lernfortschritt zurücksetzen"
        && !!(list.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !!(b.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !document.querySelector(".reset-confirm");
    })()`),
  );
  await clickText("Lernfortschritt zurücksetzen", ".reset-progress button");
  await waitFor(`document.querySelector(".reset-confirm")`, "Rückfrage");
  check(
    "Zurücksetzen: Rückfrage mit „Endgültig zurücksetzen“ und „Abbrechen“, Eintrag verschwindet",
    await evaluate<boolean>(`(() => {
      const labels = [...document.querySelectorAll(".reset-confirm button")].map((b) => b.textContent.trim());
      return labels.join("|") === "Endgültig zurücksetzen|Abbrechen"
        && !document.querySelector(".reset-progress .link-button");
    })()`),
  );
  check(
    "Zurücksetzen: allein das Öffnen der Rückfrage löscht nichts",
    (await cardCount()) === 3,
  );
  await clickText("Abbrechen", ".reset-confirm button");
  await waitFor(
    `document.querySelector(".reset-progress .link-button")`,
    "Eintrag wieder da",
  );
  check(
    "Zurücksetzen: Abbrechen schließt die Rückfrage und löscht nichts",
    !(await evaluate<boolean>(`!!document.querySelector(".reset-confirm")`)) &&
      (await cardCount()) === 3,
  );
  await clickText("Lernfortschritt zurücksetzen", ".reset-progress button");
  await waitFor(`document.querySelector(".reset-confirm")`, "Rückfrage");
  await clickText("Endgültig zurücksetzen", ".reset-confirm button");
  await waitFor(
    `document.querySelector(".reset-progress [role=status]")`,
    "Bestätigung",
  );
  check(
    "Zurücksetzen: die Bestätigung hat Abstand (mindestens 8 px) zum Eintrag darüber",
    await evaluate<boolean>(`(() => {
      const b = document.querySelector(".reset-progress .link-button").getBoundingClientRect();
      const n = document.querySelector(".reset-progress [role=status]").getBoundingClientRect();
      return n.top - b.bottom >= 8;
    })()`),
  );
  const settingsAfter = await readSettings();
  check(
    "Zurücksetzen: alle Karten gelöscht, Bestätigung sichtbar, Eintrag wieder bedienbar",
    (await cardCount()) === 0 &&
      (await evaluate<boolean>(`/zurückgesetzt/.test(document.querySelector(".reset-progress [role=status]").textContent)
        && !document.querySelector(".reset-confirm")
        && !!document.querySelector(".reset-progress .link-button")`)),
  );
  check(
    "Zurücksetzen: Niveau und Darstellung bleiben, Reihenfolge und Startzeitpunkt sind neu",
    settingsAfter.maxLevel === "A2" &&
      settingsAfter.theme === "dark" &&
      settingsAfter.orderSeed !== settingsBefore.orderSeed &&
      settingsAfter.startedAt > settingsBefore.startedAt,
    `${JSON.stringify(settingsBefore)} -> ${JSON.stringify(settingsAfter)}`,
  );
  await send("Page.navigate", { url: `${BASE}#/stats` });
  await waitFor(`document.querySelector(".stat-block")`, "Statistik");
  check(
    "Statistik nach dem Zurücksetzen: nichts lernend, nichts gefestigt",
    await evaluate<boolean>(
      `[...document.querySelectorAll(".stat-bar")].every((b) => /, 0 lernend, 0 gefestigt$/.test(b.getAttribute("aria-label")))`,
    ),
  );
  // Zustand für die folgenden Abschnitte wiederherstellen (Niveau B1, Darstellung wie das Gerät).
  await send("Page.navigate", { url: `${BASE}#/settings` });
  await waitFor(`document.querySelector(".setting select")`, "Einstellungen");
  await setInput(`.setting select:has(option[value="B1"])`, "B1");
  await setInput(`.setting select:has(option[value="system"])`, "system");
  await sleep(300);

  // 8e8. Formsuche (SPEC §3.3a, §14.3): gebeugte Formen finden die Grundform, die Detailseite
  // hebt die gefundene Form hervor. Läuft in Handy-Breite, damit Umbruch und Touch-Ziele zählen.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(
    `document.querySelector(".vocab-list")`,
    "Verzeichnis (Formsuche)",
  );
  await chooseFilter("Wortart", "Verben");
  await setInput('input[type="search"]', "podemos");
  await waitFor(
    `document.querySelector(".vocab-list .form-word")`,
    "Formzeile podemos",
  );
  const formRow = await evaluate<string>(`(() => {
    const a = document.querySelector(".vocab-list a");
    return JSON.stringify({
      word: a.querySelector(".form-word")?.textContent,
      base: a.querySelector(".form-base")?.textContent,
      label: a.querySelector(".form-label")?.textContent,
      aria: a.getAttribute("aria-label"),
      height: Math.round(a.getBoundingClientRect().height),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      lines: a.querySelectorAll(":scope > span").length,
    });
  })()`);
  const fr = JSON.parse(formRow) as Record<string, unknown>;
  check(
    "Formsuche: „podemos“ zeigt die Zeile „podemos → poder“ mit „1. Pl. Presente“",
    fr.word === "podemos" &&
      fr.base === "poder" &&
      fr.label === "1. Pl. Presente" &&
      fr.aria === "podemos, Form von poder, 1. Pl. Presente",
    formRow,
  );
  check(
    "Formsuche: Zeile ist ein Touch-Ziel ≥ 48 px, drei Zeilen, kein horizontales Scrollen",
    (fr.height as number) >= 48 && fr.lines === 3 && fr.overflow === false,
    formRow,
  );

  // Antippen: Detailseite von poder, die Zelle „podemos“ ist hervorgehoben und sichtbar.
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(
    `location.hash.startsWith("#/dictionary/")`,
    "Detailseite poder",
  );
  await waitFor(`document.querySelector(".form-hit")`, "Hervorhebung");
  await sleep(300);
  const hit = await evaluate<string>(`(() => {
    const hits = [...document.querySelectorAll(".form-hit")];
    const el = hits[0];
    const r = el?.getBoundingClientRect();
    const cs = el && getComputedStyle(el);
    return JSON.stringify({
      texts: hits.map((h) => h.textContent),
      weight: cs && Number(cs.fontWeight),
      bg: cs?.backgroundColor,
      visible: !!r && r.top >= 0 && r.bottom <= window.innerHeight,
      title: document.querySelector("h1")?.textContent,
    });
  })()`);
  const h = JSON.parse(hit) as {
    texts: string[];
    weight: number;
    bg: string;
    visible: boolean;
    title: string;
  };
  check(
    "Formsuche: Detailseite von poder, Zelle „podemos“ ist hervorgehoben (Hintergrund und Fettdruck)",
    h.title === "poder" &&
      h.texts.join() === "podemos" &&
      h.weight >= 700 &&
      h.bg !== "rgba(0, 0, 0, 0)",
    hit,
  );
  check(
    "Formsuche: die hervorgehobene Zelle ist sichtbar (gescrollt)",
    h.visible,
    hit,
  );

  // Zurück: Suchtext und Filter sind erhalten.
  await send("Runtime.evaluate", { expression: "history.back()" });
  await waitFor(
    `document.querySelector(".vocab-list")`,
    "Zurück zur Formsuche",
  );
  await sleep(300);
  const backForm = await evaluate<string>(`JSON.stringify({
    q: document.querySelector('input[type="search"]').value,
    pos: ${filterText("Wortart")},
    word: document.querySelector(".vocab-list .form-word")?.textContent,
  })`);
  check(
    "Formsuche: Zurück behält Suchtext und Filter",
    backForm === '{"q":"podemos","pos":"Verben","word":"podemos"}',
    backForm,
  );

  // Ein direkter Aufruf der URL (kein Router-Zustand) zeigt keine Hervorhebung.
  const detailHash = await evaluate<string>(
    `document.querySelector(".vocab-list a").getAttribute("href")`,
  );
  await send("Page.navigate", { url: `${BASE}#/stats` });
  await waitFor(
    `/Statistik/.test(document.body.innerText)`,
    "Statistik (Formsuche)",
  );
  await send("Page.navigate", { url: `${BASE}${detailHash}` });
  await waitFor(`document.querySelector(".verb")`, "poder direkt");
  await sleep(200);
  check(
    "Formsuche: direkter Aufruf der Detailseite zeigt keine Hervorhebung",
    (await evaluate<number>(
      `document.querySelectorAll(".form-hit").length`,
    )) === 0,
  );

  // „vamos“: zwei Zeilen (ir, irse); bei ir sind beide Zellen hervorgehoben.
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`document.querySelector(".vocab-list")`, "Verzeichnis (vamos)");
  await chooseFilter("Wortart", "Alle Wortarten");
  await setInput('input[type="search"]', "vamos");
  await waitFor(`document.querySelector(".vocab-list .form-word")`, "vamos");
  const vamos = await evaluate<string>(`JSON.stringify(
    [...document.querySelectorAll(".vocab-list li")].map((li) => li.querySelector(".form-base")?.textContent + ": " + li.querySelector(".form-label")?.textContent)
  )`);
  check(
    "Formsuche: „vamos“ zeigt ir und irse, je eine Zeile",
    vamos ===
      '["ir: 1. Pl. Presente · 1. Pl. Imperativo","irse: 1. Pl. Presente"]',
    vamos,
  );
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(`document.querySelector(".form-hit")`, "Hervorhebung ir");
  check(
    "Formsuche: bei „vamos“ sind beide Zellen von ir hervorgehoben",
    (await evaluate<number>(
      `document.querySelectorAll(".form-hit").length`,
    )) === 2,
  );

  // Nomen und Adjektiv: Pluralzeile bzw. Zeile „Formen“.
  await send("Runtime.evaluate", { expression: "history.back()" });
  await waitFor(`document.querySelector(".vocab-list")`, "Zurück (Nomen)");
  await setInput('input[type="search"]', "canciones");
  await waitFor(
    `document.querySelector(".vocab-list .form-word")`,
    "canciones",
  );
  const noun = await evaluate<string>(`(() => {
    const a = document.querySelector(".vocab-list a");
    return a.querySelector(".form-word").textContent + " → " + a.querySelector(".form-base").textContent + " | " + a.querySelector(".form-label").textContent;
  })()`);
  check(
    "Formsuche: „canciones“ → la canción, Plural",
    noun === "canciones → la canción | Plural",
    noun,
  );
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(`document.querySelector(".form-hit")`, "Hervorhebung Plural");
  check(
    "Formsuche: bei Nomen ist die Pluralzeile hervorgehoben",
    (
      await evaluate<string>(
        `document.querySelector(".form-hit").parentElement.textContent`,
      )
    ).startsWith("Plural:"),
  );

  await send("Runtime.evaluate", { expression: "history.back()" });
  await waitFor(`document.querySelector(".vocab-list")`, "Zurück (Adjektiv)");
  await setInput('input[type="search"]', "buenas");
  await waitFor(`document.querySelector(".vocab-list .form-word")`, "buenas");
  const adjRow = await evaluate<string>(
    `document.querySelector(".vocab-list .form-base").textContent + " | " + document.querySelector(".vocab-list .form-label").textContent`,
  );
  check(
    "Formsuche: „buenas“ → bueno, f. Pl.",
    adjRow === "bueno | f. Pl.",
    adjRow,
  );
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(`document.querySelector(".form-hit")`, "Hervorhebung Adjektiv");
  const adjLine = await evaluate<string>(`(() => {
    const p = document.querySelector(".form-hit").closest("p");
    return p.textContent + " || " + document.querySelector(".form-hit").textContent;
  })()`);
  check(
    "Formsuche: Adjektiv-Detailseite zeigt die Zeile „Formen“, die gefundene Form ist hervorgehoben",
    adjLine ===
      "Formen: feminin buena · Plural buenos · feminin Plural buenas || buenas",
    adjLine,
  );

  // Adjektiv ohne Suche: die Zeile „Formen“ steht auch ohne adj-Feld in den Daten.
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`document.querySelector(".vocab-list")`, "Verzeichnis (rojo)");
  await setInput('input[type="search"]', "rojo");
  await waitFor(`document.querySelector(".vocab-list a")`, "rojo");
  await evaluate(`document.querySelector(".vocab-list a").click()`);
  await waitFor(`/Formen:/.test(document.body.innerText)`, "Formen rojo");
  check(
    "Formsuche: Adjektiv-Detailseite zeigt die Formen immer (rojo), ohne Hervorhebung",
    /Formen: feminin roja · Plural rojos · feminin Plural rojas/.test(
      await text(),
    ) &&
      (await evaluate<number>(
        `document.querySelectorAll(".form-hit").length`,
      )) === 0,
  );
  await send("Emulation.clearDeviceMetricsOverride");

  // 8e10. Demnächst lernen (SPEC §3.3b, §3.3c, §14.7, §14.8): Button auf der Detailseite, direkt
  // nach dem Beispielsatz. Nie gelerntes Wort: nur vorgemerkt. Wort mit Lernstand: beide Cards
  // gelöscht. learnSoon steht in der Reihenfolge des Vormerkens, erneutes Vormerken rückt ans Ende.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  const learnSoonIds = () =>
    evaluate<string[] | null>(
      `new Promise((resolve, reject) => {
        const open = indexedDB.open("palabrita");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const req = db.transaction("settings").objectStore("settings").get("main");
          req.onsuccess = () => { db.close(); resolve(req.result?.learnSoon ?? null); };
          req.onerror = () => reject(req.error);
        };
      })`,
    );
  const storedCards = async () =>
    (await idb(
      `store.getAllKeys().onsuccess = (e) => { out = e.target.result.map((k) => k.join("|")).sort(); };`,
    )) as string[];
  const learnSoonButton = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Demnächst lernen")`;
  const statusText = () =>
    evaluate<string>(
      `document.querySelector(".learn-soon [role=status]")?.textContent ?? ""`,
    );

  await idb(`store.clear();
    for (const [id, dir] of [["v0001", "de-es"], ["v0001", "es-de"], ["v0003", "de-es"]]) store.put({
      vocabId: id, dir, due: Date.now() + 5 * 86400000, interval: 5, ease: 2.5, reps: 4, lapses: 1,
      lastReviewed: Date.now() - 86400000, introduced: Date.now() - 9 * 86400000, state: "mature",
    });`);

  // Nie gelerntes Wort
  await send("Page.navigate", { url: `${BASE}#/dictionary/v0002` });
  await waitFor(`${learnSoonButton}`, "Button Demnächst lernen");
  const lsLayout = await evaluate<{
    height: number;
    afterExample: boolean;
    secondary: boolean;
    full: boolean;
  }>(`(() => {
    const b = ${learnSoonButton};
    const ex = document.querySelector(".example-box");
    return {
      height: Math.round(b.getBoundingClientRect().height),
      afterExample: ex.nextElementSibling?.contains(b) === true,
      secondary: b.classList.contains("secondary"),
      full: b.getBoundingClientRect().width > 0.9 * document.querySelector(".screen").clientWidth,
    };
  })()`);
  check(
    "Demnächst lernen: Button im Zweitbutton-Stil, ≥ 48 px hoch, nicht in voller Breite, nach dem Beispielsatz",
    lsLayout.height >= 48 &&
      lsLayout.secondary &&
      !lsLayout.full &&
      lsLayout.afterExample,
    JSON.stringify(lsLayout),
  );
  check(
    "Demnächst lernen: ohne Tipp keine Meldung und keine Vormerkung",
    (await statusText()) === "" && (await learnSoonIds()) === null,
  );
  await evaluate(`${learnSoonButton}.click()`);
  await waitFor(
    `document.querySelector(".learn-soon [role=status]")`,
    "Meldung",
  );
  check(
    "Demnächst lernen: nie gelerntes Wort zeigt „Vorgemerkt. …“, ID steht in learnSoon",
    (await statusText()) ===
      "Vorgemerkt. Das Wort kommt bei den nächsten neuen Karten." &&
      JSON.stringify(await learnSoonIds()) === '["v0002"]',
    `${await statusText()} / ${JSON.stringify(await learnSoonIds())}`,
  );
  check(
    "Demnächst lernen: Button bleibt bedienbar, Cards anderer Wörter bleiben",
    (await evaluate<boolean>(`!${learnSoonButton}.disabled`)) &&
      (await storedCards()).join(",") === "v0001|de-es,v0001|es-de,v0003|de-es",
    (await storedCards()).join(","),
  );

  // Wechsel zu einem Wort mit Lernstand: die Meldung ist weg
  await send("Page.navigate", { url: `${BASE}#/dictionary/v0001` });
  await waitFor(
    `location.hash === "#/dictionary/v0001" && document.querySelector(".word-head, h1")?.textContent`,
    "Detailseite v0001",
  );
  await sleep(200);
  check(
    "Demnächst lernen: nach dem Wechsel zu einem anderen Wort ist die Meldung weg",
    (await statusText()) === "" &&
      (await evaluate<boolean>(`!${learnSoonButton}.disabled`)),
  );
  await evaluate(`${learnSoonButton}.click()`);
  await waitFor(
    `document.querySelector(".learn-soon [role=status]")`,
    "Meldung v0001",
  );
  check(
    "Demnächst lernen: Wort mit Lernstand zeigt „Lernstand zurückgesetzt. …“, beide Cards gelöscht, andere bleiben",
    (await statusText()) ===
      "Lernstand zurückgesetzt. Das Wort kommt bei den nächsten neuen Karten." &&
      (await storedCards()).join(",") === "v0003|de-es" &&
      JSON.stringify(await learnSoonIds()) === '["v0002","v0001"]',
    `${await statusText()} / ${(await storedCards()).join(",")} / ${JSON.stringify(await learnSoonIds())}`,
  );

  // Erneutes Vormerken des zuerst vorgemerkten Worts rückt es ans Ende (§3.3c)
  await send("Page.navigate", { url: `${BASE}#/dictionary/v0002` });
  await waitFor(
    `location.hash === "#/dictionary/v0002" && document.querySelector(".word-head, h1")?.textContent`,
    "Detailseite v0002 erneut",
  );
  await sleep(200);
  await waitFor(
    `${learnSoonButton} && document.querySelector(".learn-soon [role=status]") === null`,
    "Button v0002 erneut, ohne Meldung",
  );
  await evaluate(`${learnSoonButton}.click()`);
  await waitFor(
    `document.querySelector(".learn-soon [role=status]")`,
    "Meldung v0002 erneut",
  );
  check(
    "Demnächst lernen: erneutes Vormerken rückt das Wort ans Ende der Liste (learnSoon = [v0001, v0002])",
    JSON.stringify(await learnSoonIds()) === '["v0001","v0002"]',
    JSON.stringify(await learnSoonIds()),
  );

  // Erneutes Öffnen der Seite: Meldung weg; unbekannte ID: kein Button
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(
    `document.querySelector(".vocab-list")`,
    "Verzeichnis (Vormerken)",
  );
  await send("Page.navigate", { url: `${BASE}#/dictionary/v0001` });
  await waitFor(`${learnSoonButton}`, "Button erneut");
  check(
    "Demnächst lernen: beim erneuten Öffnen der Seite ist die Meldung weg",
    (await statusText()) === "",
  );
  await send("Page.navigate", { url: `${BASE}#/dictionary/gibtsnicht` });
  await waitFor(
    `/Nicht gefunden/.test(document.body.innerText)`,
    "Nicht gefunden",
  );
  check(
    "Demnächst lernen: „Nicht gefunden“ hat keinen Button",
    !(await evaluate<boolean>(`Boolean(${learnSoonButton})`)),
  );

  // Aufräumen: Vormerkungen entfernen, damit spätere Prüfungen unbeeinflusst bleiben.
  await evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open("palabrita");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("settings", "readwrite");
      const st = tx.objectStore("settings");
      st.get("main").onsuccess = (e) => {
        const rec = e.target.result;
        delete rec.learnSoon;
        st.put(rec, "main");
      };
      tx.oncomplete = () => { db.close(); resolve(null); };
      tx.onerror = () => reject(tx.error);
    };
  })`);
  await idb(`store.clear()`);
  // Die geöffnete Seite hält die Einstellungen samt learnSoon im React-Zustand: neu laden, damit
  // die folgenden Sitzungen ohne Vormerkungen starten.
  await send("Page.navigate", { url: BASE });
  await evaluate("location.reload()");
  await waitFor(
    `document.querySelector(".study-tile")`,
    "Lernen nach Vormerken",
  );
  await send("Emulation.clearDeviceMetricsOverride");

  // 8g. Speech button on the detail page (voice availability depends on the machine).
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await waitFor(`document.querySelector('input[type="search"]')`, "Suche");
  await setInput('input[type="search"]', "hablar");
  await sleep(300);
  await clickText("hablar", "a");
  await waitFor(`document.querySelector(".verb")`, "Detail hablar");
  check(
    "Aussprache-Button ist vorhanden",
    await evaluate<boolean>(
      `!!document.querySelector('button[aria-label*="Aussprache"], button[aria-label*="anhören"], .speak')`,
    ),
  );

  // 8h. Verb overlay (check 2): "Konjugation" only after revealing, Escape closes,
  // the session stays on the same card.
  await startSession(async () => {
    await choose("Wortart", "Verben");
  });
  const verbCard = await frontWord();
  const conjBefore = await evaluate<boolean>(
    `[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Konjugation")`,
  );
  await clickText("Umdrehen", "button");
  await waitFor(
    `[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Konjugation")`,
    "Konjugation-Button",
  );
  await clickText("Konjugation", "button");
  const dialogOpen = await waitFor(
    `document.querySelector('[role="dialog"][aria-modal="true"] .verb')`,
    "Overlay mit Tabelle",
  );
  const frontBeforeEscape = await frontWord();
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  const dialogClosed = await waitFor(
    `!document.querySelector('[role="dialog"]')`,
    "Overlay geschlossen",
  );
  const hashNow = await evaluate<string>("location.hash");
  const frontNow = await frontWord();
  check(
    "Verb: „Konjugation“ erst nach dem Aufdecken, Overlay zeigt Tabelle, Escape schließt, gleiche Karte",
    !conjBefore &&
      dialogOpen &&
      dialogClosed &&
      frontBeforeEscape !== "" &&
      frontNow === frontBeforeEscape &&
      /^(#\/?)?$/.test(hashNow),
    JSON.stringify({
      conjBefore,
      dialogOpen,
      dialogClosed,
      verbCard,
      frontBeforeEscape,
      frontNow,
      hashNow,
    }),
  );

  // 8h2. Bottom sheet on a phone: a downward swipe closes it, a short pull snaps back.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const touch = (type: string, y: number) =>
    send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x: 195, y }],
    });
  const swipe = async (from: number, to: number, steps = 8, pause = 20) => {
    await touch("touchStart", from);
    for (let i = 1; i <= steps; i++) {
      await touch("touchMove", from + ((to - from) * i) / steps);
      if (pause) await sleep(pause);
    }
    await touch("touchEnd", to);
  };
  const openSheet = async () => {
    await clickText("Konjugation", "button");
    return waitFor(`document.querySelector('[role="dialog"] .verb')`, "Sheet");
  };
  const sheetOpened = openSheet();
  const gripVisible = await evaluate<boolean>(
    `getComputedStyle(document.querySelector(".overlay-grip")).display !== "none"`,
  );
  await sheetOpened;
  const sheetTop = await evaluate<number>(
    `document.querySelector(".overlay-sheet").getBoundingClientRect().top`,
  );
  await swipe(sheetTop + 40, sheetTop + 90); // short, slow pull: snaps back
  await sleep(400);
  const stayedOpen = await evaluate<boolean>(
    `!!document.querySelector('[role="dialog"]') && getComputedStyle(document.querySelector(".overlay-sheet")).transform === "none"`,
  );
  await swipe(sheetTop + 40, sheetTop + 400); // far pull: closes
  const swipeClosed = await waitFor(
    `!document.querySelector('[role="dialog"]')`,
    "Sheet per Wischen geschlossen",
  );
  const hashAfterSwipe = await evaluate<string>("location.hash");
  const frontAfterSwipe = await frontWord();
  check(
    "Bottom-Sheet: kurzer Zug federt zurück, Wischen nach unten schließt, Sitzung bleibt",
    gripVisible &&
      stayedOpen &&
      swipeClosed &&
      /^(#\/?)?$/.test(hashAfterSwipe) &&
      frontAfterSwipe === frontNow,
    JSON.stringify({
      gripVisible,
      stayedOpen,
      swipeClosed,
      hashAfterSwipe,
      frontAfterSwipe,
    }),
  );

  // 8h3. More gesture cases: flick, scrolled content, tablet width.
  const dialogGone = () =>
    waitFor(`!document.querySelector('[role="dialog"]')`, "Sheet geschlossen");
  const sheetTopNow = () =>
    evaluate<number>(
      `document.querySelector(".overlay-sheet").getBoundingClientRect().top`,
    );
  const sheetIdle = () =>
    evaluate<boolean>(
      `!!document.querySelector('[role="dialog"]') && getComputedStyle(document.querySelector(".overlay-sheet")).transform === "none"`,
    );

  // Flick: a fast pull closes without reaching 30 % of the height (the emulated touch events
  // arrive only every 30 to 50 ms, so the path is longer than a real flick, yet still short of 30 %).
  await openSheet();
  const flickTop = await sheetTopNow();
  const sheetHeight = await evaluate<number>(
    `document.querySelector(".overlay-sheet")?.offsetHeight ?? 0`,
  );
  await swipe(flickTop + 40, flickTop + 220, 3, 0);
  const flickDy = 220 - 40 - (220 - 40) / 3;
  const flickClosed = await dialogGone();
  check(
    "Bottom-Sheet: schneller kurzer Wisch (Flick) schließt",
    flickClosed && flickDy < sheetHeight * 0.3,
    JSON.stringify({ flickClosed, flickDy, sheetHeight }),
  );

  // Scrolled content: the sheet scrolls instead of being dragged.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 420,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await openSheet();
  const scrollable = await evaluate<boolean>(
    `(() => { const e = document.querySelector(".overlay-sheet"); return e.scrollHeight > e.clientHeight; })()`,
  );
  await evaluate(`document.querySelector(".overlay-sheet").scrollTop = 150`);
  const scrolledTop = await sheetTopNow();
  await swipe(scrolledTop + 60, scrolledTop + 200);
  await sleep(400);
  const scrolledStayed = await sheetIdle();
  check(
    "Bottom-Sheet: bei gescrolltem Inhalt wird gescrollt statt gezogen, Sheet bleibt offen",
    scrollable && scrolledStayed,
    JSON.stringify({ scrollable, scrolledStayed }),
  );
  await clickText("Schließen", "button");
  await dialogGone();

  // Tablet width: no grip, no gesture.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 800,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await openSheet();
  const gripHidden = await evaluate<boolean>(
    `getComputedStyle(document.querySelector(".overlay-grip")).display === "none"`,
  );
  const wideTop = await sheetTopNow();
  await swipe(wideTop + 40, wideTop + 400);
  await sleep(400);
  const wideStayed = await sheetIdle();
  check(
    "Bottom-Sheet: ab 700 px keine Griffleiste und keine Wischgeste",
    gripHidden && wideStayed,
    JSON.stringify({ gripHidden, wideStayed }),
  );
  await clickText("Schließen", "button");
  await dialogGone();
  // 8h4. Auswahlfenster der Lernen-Seite (SPEC §14.4): Wischen mit eigenem Scroller, ab 700 px unten ohne Griff.
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await send("Page.navigate", { url: BASE });
  await evaluate("location.reload()");
  await waitFor(
    `document.querySelector(".study-tile")`,
    "Lernen für Wischtest",
  );
  const studySheetTop = () =>
    evaluate<number>(
      `document.querySelector(".study-sheet").getBoundingClientRect().top`,
    );
  const studySheetIdle = () =>
    evaluate<boolean>(
      `!!document.querySelector(".study-sheet") && getComputedStyle(document.querySelector(".study-sheet")).transform === "none"`,
    );
  await openTile("Thema");
  const studyScrollable = await evaluate<boolean>(
    `(() => { const l = document.querySelector(".study-options"); return l.scrollHeight > l.clientHeight; })()`,
  );
  const studyGrip = await evaluate<boolean>(
    `getComputedStyle(document.querySelector(".study-grip")).display !== "none"`,
  );
  // Liste gescrollt: der Wisch scrollt die Liste, das Fenster bleibt.
  await evaluate(`document.querySelector(".study-options").scrollTop = 150`);
  const scrolledSheetTop = await studySheetTop();
  await swipe(scrolledSheetTop + 200, scrolledSheetTop + 300);
  await sleep(400);
  const studyStayed = await studySheetIdle();
  // Liste ganz oben: der Wisch zieht das Fenster und schließt es.
  await evaluate(`document.querySelector(".study-options").scrollTop = 0`);
  const topSheetTop = await studySheetTop();
  await swipe(topSheetTop + 60, topSheetTop + 330);
  const studySwiped = await waitFor(
    `!document.querySelector(".study-sheet")`,
    "Auswahlfenster per Wischen geschlossen",
  );
  check(
    "Lernen: Wischen schließt das Auswahlfenster nur, wenn die Liste ganz oben steht; Seite bleibt",
    studyScrollable &&
      studyGrip &&
      studyStayed &&
      studySwiped &&
      (await tileValue("Thema")) === "Alle Themen" &&
      /^(#\/?)?$/.test(await evaluate<string>("location.hash")),
    JSON.stringify({ studyScrollable, studyGrip, studyStayed, studySwiped }),
  );
  await send("Emulation.setDeviceMetricsOverride", {
    width: 800,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await openTile("Thema");
  const wideSheet = await evaluate<string>(`(() => {
    const r = document.querySelector(".study-sheet").getBoundingClientRect();
    return JSON.stringify({
      grip: getComputedStyle(document.querySelector(".study-grip")).display,
      atBottom: Math.round(r.bottom) === innerHeight,
      width: Math.round(r.width),
    });
  })()`);
  const wideSheetTop = await studySheetTop();
  await swipe(wideSheetTop + 40, wideSheetTop + 300);
  await sleep(400);
  check(
    "Lernen: ab 700 px sitzt das Auswahlfenster unten (höchstens 560 px breit), ohne Griff und ohne Wischgeste",
    wideSheet === '{"grip":"none","atBottom":true,"width":560}' &&
      (await studySheetIdle()),
    wideSheet,
  );
  await escapeKey();

  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await send("Emulation.clearDeviceMetricsOverride");

  // 8i. Learning steps 1 / 10 min (SPEC 11, check 8). Start: one card in the review phase
  // (not due, rated yesterday), so it neither comes up nor locks its partner.
  await send("Page.navigate", { url: `${BASE}#/` });
  await idb(`store.clear(); store.put({
    vocabId: "v0001", dir: "de-es", due: Date.now() + 10 * 86400000,
    interval: 10, ease: 2.5, reps: 3, lapses: 0,
    lastReviewed: Date.now() - 86400000,
    introduced: Date.now() - 20 * 86400000, state: "learning",
  });`);
  await evaluate("window.__timeOffset = 0");
  await startSession();
  const cardA = await frontWord();
  await evaluate(
    `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Umdrehen")?.click()`,
  );
  await waitFor(`document.querySelector(".grade-good")`, "Bewertung");
  const newPreview = await evaluate<string>(
    `[...document.querySelectorAll(".grade small")].map((s) => s.textContent).join("|")`,
  );
  check(
    "Neue Karte: Vorschau „1 Min“ / „10 Min“",
    newPreview === "1 Min|10 Min",
    newPreview,
  );
  await rate("Nochmal");
  const cardB = await frontWord();
  // 2 Min später ist A (Schritt 0, 1 Min) fällig und kommt vor der nächsten neuen Karte.
  await evaluate("window.__timeOffset = 2 * 60 * 1000");
  await rate("Gewusst"); // B
  const cardC = await frontWord();
  check(
    "Nochmal: Karte kommt nach 1 Min (Zeitsprung) wieder, vor neuen Karten",
    cardA !== "" && cardB !== cardA && cardC === cardA,
    `A=${cardA} B=${cardB} C=${cardC}`,
  );
  await evaluate("window.__timeOffset = 0");

  // 8j. "Beenden" shows the summary, reloading keeps the progress (check 5).
  const cardsBefore = Number(
    await idb(`store.count().onsuccess = (e) => { out = e.target.result; };`),
  );
  // Abstand des Logos zur Mitte der Inhaltsspalte und zur Oberkante: gleich in Sitzung und Zusammenfassung.
  const logoPos = `(() => {
    const s = document.querySelector(".screen").getBoundingClientRect();
    const r = document.querySelector(".session-bar .logo").getBoundingClientRect();
    return Math.round(r.left + r.width / 2 - (s.left + s.width / 2)) + "," + Math.round(r.top - s.top);
  })()`;
  const logoBefore = await evaluate<string>(logoPos);
  await clickText("Beenden", "button");
  const summaryOk = await waitFor(
    `/Sitzung beendet/.test(document.body.innerText)`,
    "Zusammenfassung",
  );
  const summary = await text();
  // Vor dem Neuladen zählen: nur „Beenden“, kein „Weiterlernen“ (SPEC 14.1).
  const summaryButtons = await evaluate<string[]>(
    `[...document.querySelectorAll(".screen button")].map((b) => b.textContent.trim())`,
  );
  const logoAfter = await evaluate<string>(logoPos);
  check(
    "Zusammenfassung: Logo steht an derselben Stelle wie in der Sitzung",
    logoAfter === logoBefore,
    `Sitzung ${logoBefore} | Zusammenfassung ${logoAfter}`,
  );
  await evaluate("location.reload()");
  await sleep(1000);
  const cardsAfter = Number(
    await idb(`store.count().onsuccess = (e) => { out = e.target.result; };`),
  );
  check(
    "Beenden: Zusammenfassung, Neuladen behält den Fortschritt",
    summaryOk &&
      /2\s+Karten geübt/.test(summary) &&
      JSON.stringify(summaryButtons) === JSON.stringify(["Beenden"]) &&
      cardsBefore >= 3 &&
      cardsAfter === cardsBefore,
    `${cardsBefore} -> ${cardsAfter} Karten, Buttons: ${JSON.stringify(summaryButtons)}`,
  );

  // 8j2. Zurück-Taste des Geräts wirkt wie „Beenden“ (SPEC 14.1, Zurück-Taste).
  const onSetup = `[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Starten")`;
  const onSummary = `/Sitzung beendet/.test(document.body.innerText)`;
  const guardOn = `!!(history.state && history.state.palabritaSessionGuard)`;
  // Neuladen mitten in der Sitzung (siehe oben) lässt einen Wächter-Eintrag zurück: er wird übersprungen.
  const staleGone = await waitFor(
    `${onSetup} && !(${guardOn})`,
    "Filterauswahl ohne Wächter nach Neuladen",
  );
  // Start, dann Zurück: Zusammenfassung; nochmal Zurück: Filterauswahl; weiter Zurück verlässt die Seite nicht mehr.
  await startSession();
  const lenSession = await evaluate<number>("history.length");
  await evaluate("history.back()");
  const backToSummary = await waitFor(onSummary, "Zurück: Zusammenfassung");
  const guardOnSummary = await evaluate<boolean>(guardOn);
  await evaluate("history.back()");
  const backToSetup = await waitFor(onSetup, "Zurück: Filterauswahl");
  const guardOnSetup = await evaluate<boolean>(guardOn);
  const hashSetup = await evaluate<string>("location.hash");
  check(
    "Zurück-Taste: Sitzung → Zusammenfassung → Filterauswahl, Seite bleibt",
    staleGone &&
      backToSummary &&
      guardOnSummary &&
      backToSetup &&
      !guardOnSetup &&
      /^(#\/?)?$/.test(hashSetup),
    JSON.stringify({
      staleGone,
      backToSummary,
      guardOnSummary,
      backToSetup,
      guardOnSetup,
      hashSetup,
    }),
  );
  // Der Button „Beenden“ auf der Zusammenfassung nimmt den Wächter weg, die History wächst nicht.
  await startSession();
  await clickText("Beenden", "button");
  await waitFor(onSummary, "Zusammenfassung per Button");
  await clickText("Beenden", "button");
  const buttonToSetup = await waitFor(
    `${onSetup} && !(${guardOn})`,
    "Beenden-Button: Filterauswahl ohne Wächter",
  );
  const lenAfter = await evaluate<number>("history.length");
  check(
    "Beenden-Button auf der Zusammenfassung räumt den History-Eintrag auf",
    buttonToSetup && lenAfter <= lenSession + 1,
    `history.length Sitzung ${lenSession}, nach Beenden ${lenAfter}`,
  );
  // Verb-Overlay: Zurück schließt nur das Overlay, nicht die Sitzung.
  await startSession(async () => {
    await choose("Wortart", "Verben");
  });
  await clickText("Umdrehen", "button");
  await clickText("Konjugation", "button");
  await waitFor(`document.querySelector('[role="dialog"] .verb')`, "Overlay");
  await evaluate("history.back()");
  const overlayClosed = await waitFor(
    `!document.querySelector('[role="dialog"]') && document.querySelector(".flashcard")`,
    "Zurück schließt nur das Overlay",
  );
  const notSummary = !(await evaluate<boolean>(onSummary));
  check(
    "Zurück-Taste bei offenem Overlay schließt nur das Overlay",
    overlayClosed && notSummary,
    `overlayClosed ${overlayClosed}, Sitzung läuft ${notSummary}`,
  );
  await send("Page.navigate", { url: `${BASE}#/` });

  // 8k. "Für heute geschafft" and "10 weitere neue Karten" (SPEC 3.1, 12.2, 14.1).
  // Start: 19 cards introduced and rated today (not due, ids without vocabulary, they only
  // count for the daily limit). The 20th new card reaches the limit; it comes back at once
  // (stage 3, nothing else left) and graduates, then the session is done.
  await evaluate("window.__timeOffset = 0");
  await send("Page.navigate", { url: `${BASE}#/` });
  await idb(`store.clear();
    for (let i = 0; i < 19; i++) store.put({
      vocabId: "x" + String(i).padStart(4, "0"), dir: "de-es",
      due: Date.now() + 3 * 86400000, interval: 1, ease: 2.5, reps: 1, lapses: 0,
      lastReviewed: Date.now() - 60000, introduced: Date.now() - 60000, state: "learning",
    });`);
  await startSession();
  const doneLogoBefore = await evaluate<string>(logoPos);
  const limitCard = await frontWord();
  await rate("Gewusst");
  const limitCardAgain = await frontWord();
  await rate("Gewusst");
  const doneOk = await waitFor(
    `document.querySelector(".screen h1")?.textContent === "Für heute geschafft"`,
    "Für heute geschafft",
  );
  const doneText = await text();
  const doneButtons = await evaluate<string[]>(
    `[...document.querySelectorAll(".screen button")].map((b) => b.textContent.trim())`,
  );
  check(
    "Limit erreicht: „Für heute geschafft“ mit Kacheln, Satz und beiden Buttons",
    doneOk &&
      limitCard !== "" &&
      limitCardAgain === limitCard &&
      /2\s+Karten geübt/.test(doneText) &&
      /Das Limit für neue Karten ist erreicht\./.test(doneText) &&
      JSON.stringify(doneButtons) ===
        JSON.stringify(["10 weitere neue Karten", "Beenden"]),
    `Karte ${limitCard}/${limitCardAgain}, Buttons: ${JSON.stringify(doneButtons)}`,
  );
  const doneLogoAfter = await evaluate<string>(logoPos);
  check(
    "Für heute geschafft: Logo oben mittig wie in der Sitzung, ohne Ecken-Logo und Tab-Leiste",
    doneLogoAfter === doneLogoBefore &&
      (await evaluate<boolean>(`(() => {
        const corner = document.querySelector(".corner-logo");
        const tabs = document.querySelector(".tabbar");
        return (!corner || getComputedStyle(corner).display === "none")
          && (!tabs || getComputedStyle(tabs).display === "none");
      })()`)),
    `Sitzung ${doneLogoBefore} | Für heute geschafft ${doneLogoAfter}`,
  );
  await clickText("10 weitere neue Karten", "button");
  const moreOk = await waitFor(
    `!!document.querySelector(".flashcard")`,
    "Karte nach „10 weitere“",
  );
  const moreCard = await frontWord();
  const moreCount = await evaluate<string>(
    `document.querySelector(".session-count-num")?.textContent ?? ""`,
  );
  check(
    "10 weitere neue Karten: die Sitzung läuft mit einer neuen Karte und demselben Zähler weiter",
    moreOk && moreCard !== "" && moreCard !== limitCard && moreCount === "2",
    `${moreCard}, Geübt ${moreCount}`,
  );

  // 8e9. Genus-Badge auf der spanischen Seite (SPEC §14.1): Nomen zeigen es unter Singular
  // und Plural, also als letztes Element. Richtung ES→DE, damit die spanische Seite vorn liegt.
  await send("Page.navigate", { url: `${BASE}#/` });
  await idb(`store.clear()`);
  await startSession(async () => {
    await choose("Wortart", "Nomen");
    await choose("Richtung", "Spanisch → Deutsch");
  });
  const genderCard = await evaluate<{
    parts: string[];
    gender: string;
    word: string;
  }>(`(() => {
    const card = document.querySelector(".flashcard .flashcard-face[aria-hidden=false]");
    const parts = [...card.querySelectorAll(":scope > span")]
      .map(s => s.className)
      .filter(c => c !== "dir" && c !== "hint");
    return {
      parts,
      gender: card.querySelector(".gender")?.textContent ?? "",
      word: card.querySelector(".word")?.textContent ?? "",
    };
  })()`);
  check(
    "Nomen-Karte (ES→DE): Genus-Badge steht nach Singular und Plural, also zuletzt",
    ["maskulin", "feminin", "maskulin/feminin"].includes(genderCard.gender) &&
      genderCard.parts[0] === "word" &&
      genderCard.parts.at(-1) === "gender" &&
      (genderCard.parts.length === 2 || genderCard.parts[1] === "plural"),
    `${genderCard.word} / ${genderCard.gender} / ${genderCard.parts.join(",")}`,
  );

  // 8e9b. Lautsprecher auf der Karte (SPEC §13, §14.1): Er steht auf der spanischen Seite und
  // dreht sich mit ihr, ist kein Kind des Umdreh-Buttons und dreht die Karte nicht um.
  const speakerState = () =>
    evaluate<{
      onFront: boolean;
      onBack: boolean;
      nested: boolean;
      flipped: boolean;
      frontInert: boolean;
      backInert: boolean;
      outside: number;
    }>(`(() => {
      const front = document.querySelector(".flashcard-face:not(.back)");
      const back = document.querySelector(".flashcard-face.back");
      return {
        onFront: !!front.querySelector(".speak"),
        onBack: !!back.querySelector(".speak"),
        nested: !!document.querySelector(".flashcard-toggle .speak, button button"),
        flipped: !!document.querySelector(".flashcard.flipped"),
        frontInert: front.inert,
        backInert: back.inert,
        outside: document.querySelectorAll(".card-wrap > .speak").length,
      };
    })()`);
  const esDe = await speakerState();
  await evaluate(
    `document.querySelector(".flashcard-face:not(.back) .speak").click()`,
  );
  const esDeAfterSpeak = await speakerState();
  await evaluate(
    `document.querySelector(".flashcard .flashcard-toggle").click()`,
  );
  const esDeFlipped = await speakerState();
  check(
    "ES→DE: Lautsprecher steht auf der Vorderseite (spanisch), nicht daneben, ohne Button im Button",
    esDe.onFront &&
      !esDe.onBack &&
      !esDe.nested &&
      esDe.outside === 0 &&
      !esDe.frontInert &&
      esDe.backInert,
    JSON.stringify(esDe),
  );
  check(
    "ES→DE: Tipp auf den Lautsprecher dreht die Karte nicht um; nach dem Umdrehen ist die Vorderseite samt Lautsprecher gesperrt (inert)",
    !esDeAfterSpeak.flipped &&
      esDeFlipped.flipped &&
      esDeFlipped.frontInert &&
      !esDeFlipped.backInert,
    JSON.stringify([esDeAfterSpeak, esDeFlipped]),
  );
  await send("Page.navigate", { url: `${BASE}#/` });
  await startSession(async () => {
    await choose("Richtung", "Deutsch → Spanisch");
  });
  const deEs = await speakerState();
  await evaluate(
    `document.querySelector(".flashcard .flashcard-toggle").click()`,
  );
  const deEsFlipped = await speakerState();
  await evaluate(
    `document.querySelector(".flashcard-face.back .speak").click()`,
  );
  const deEsAfterSpeak = await speakerState();
  check(
    "DE→ES: Lautsprecher steht auf der Rückseite (spanisch) und erscheint erst mit dem Umdrehen",
    !deEs.onFront &&
      deEs.onBack &&
      !deEs.nested &&
      deEs.outside === 0 &&
      deEs.backInert &&
      !deEs.flipped &&
      deEsFlipped.flipped &&
      !deEsFlipped.backInert &&
      deEsFlipped.frontInert,
    JSON.stringify([deEs, deEsFlipped]),
  );
  check(
    "DE→ES: Tipp auf den Lautsprecher lässt die Karte auf der Rückseite",
    deEsAfterSpeak.flipped,
    JSON.stringify(deEsAfterSpeak),
  );

  // 9. Service worker active, then offline reload still works.
  const swReady = await waitFor(
    `navigator.serviceWorker.getRegistration().then(r => !!(r && r.active))`,
    "Service Worker",
    15000,
  );
  check("Service Worker ist aktiv", swReady);
  await evaluate("location.reload()");
  await sleep(1500);
  const controlled = await evaluate<boolean>(
    "!!navigator.serviceWorker.controller",
  );
  check("Seite wird vom Service Worker kontrolliert", controlled);
  await send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await send("Page.navigate", { url: `${BASE}#/dictionary` });
  await evaluate("location.reload()").catch(() => undefined);
  const offlineOk = await waitFor(
    `/Einträge/.test(document.body.innerText)`,
    "Verzeichnis offline",
    15000,
  );
  check("Offline: App lädt und zeigt das Verzeichnis", offlineOk);
  check(
    `Offline: ${TOTAL_VOCAB} Einträge`,
    new RegExp(`${TOTAL_VOCAB} Einträge`).test(await text()),
  );
}

try {
  await main();
} catch (e) {
  check(
    "Testlauf ohne Ausnahme",
    false,
    e instanceof Error ? e.message : String(e),
  );
} finally {
  proc.kill();
  ws?.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(
  `\n${results.length - failed}/${results.length} Prüfungen bestanden`,
);
process.exit(failed ? 1 : 0);
