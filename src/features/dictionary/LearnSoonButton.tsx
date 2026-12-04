import { useState } from "react";
import { useAppData } from "../../hooks/useAppData";

/** idle → working → reset (hatte Lernstand) oder marked (ohne Lernstand) oder error. */
type State = "idle" | "working" | "reset" | "marked" | "error";

/**
 * „Demnächst lernen“ auf der Detailseite (SPEC §3.3b, §14.7): löscht den Lernstand des Worts und
 * merkt es vor. Keine Rückfrage, kein Rückgängig. Mit `key={entry.id}` einhängen, damit Meldung
 * und Zustand beim Wechsel zu einem anderen Wort verschwinden.
 */
export function LearnSoonButton({ vocabId }: { vocabId: string }) {
  const { markLearnSoon } = useAppData();
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");

  async function onClick() {
    setState("working");
    try {
      setState((await markLearnSoon(vocabId)) ? "reset" : "marked");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState("error");
    }
  }

  return (
    <div className="learn-soon">
      <button
        type="button"
        className="btn secondary"
        onClick={() => void onClick()}
        disabled={state === "working"}
      >
        Demnächst lernen
      </button>
      {state === "reset" && (
        <p className="notice" role="status">
          Lernstand zurückgesetzt. Das Wort kommt bei den nächsten neuen Karten.
        </p>
      )}
      {state === "marked" && (
        <p className="notice" role="status">
          Vorgemerkt. Das Wort kommt bei den nächsten neuen Karten.
        </p>
      )}
      {state === "error" && (
        <p className="notice" role="alert">
          Vormerken fehlgeschlagen: {error}
        </p>
      )}
    </div>
  );
}
