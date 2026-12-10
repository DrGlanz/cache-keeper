/** Kosten in US-Dollar, aufgeteilt nach Art. */
export type Posten = { ein: number; aus: number; lesen: number; schreiben: number }

/** Was der Cache der Hauptunterhaltung gerade meldet. */
export type CacheStand = {
  expiresAt?: number
  ttl: '5m' | '1h'
  isWarm: boolean
  recacheTokens?: number
  lastMissCauses?: string[]
  /** Aus dem Protokoll geschaetzt, weil die App (z. B. nach einem Neustart) nichts meldet. */
  geschaetzt?: boolean
}

/** Schalter und Zaehler fuers Warmhalten. */
export type Halten = { an: boolean; anzahl: number; letzteAt?: number }

/** Kosten der Sitzung zu API-Listenpreisen. */
export type Bericht = {
  haupt: Posten
  ping: Posten
  pingAnzahl: number
  agenten: { name: string; usd: number }[]
  agentenUsd: number
  gesamt: number
  modell?: string
  /** Modell-IDs ohne bekannten Preis (wie Opus 5.5 gerechnet). */
  unbekannteModelle: string[]
  /** Kosten aus den Protokollen dieser Unterhaltung (Hauptchat, Warmhalten, Subagenten). */
  protokollUsd: number
  /** Was Claude Code selbst zählt und in den Protokollen fehlt: Zusammenfassungen, Hintergrund, Vorgänger-Sitzung. */
  rest: number
  /** Die Unterhaltung setzt eine frühere Sitzung fort. */
  vorgaenger: boolean
  /** Kosten vor einem /clear in dieser Sitzung. */
  vorClear: number
  /** Die Protokolle werden gerade (zum ersten Mal) im Hintergrund gelesen: Aufschlüsselung unvollständig. */
  liest: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'cache-keeper': {
      jetzt: number
      cache: Shaped<CacheStand | null>
      halten: Shaped<Halten>
      bericht: Shaped<Bericht | null>
      diagnose: string
    }
  }
}
