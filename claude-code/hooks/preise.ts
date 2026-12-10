import type { Posten } from '../types'

/** Listenpreise in US-Dollar je Million Tokens (Stand 03.11.2026). */
type Preis = { ein: number; aus: number; lesen: number }

// Laengere Kennungen zuerst: Es zaehlt der erste passende Anfang.
const PREISE: [string, Preis][] = [
  ['claude-fable-5-2', { ein: 8, aus: 40, lesen: 0.2 }],
  ['claude-mythos-5-2', { ein: 8, aus: 40, lesen: 0.2 }],
  ['claude-fable-5-1', { ein: 10, aus: 50, lesen: 0.25 }],
  ['claude-mythos-5-1', { ein: 10, aus: 50, lesen: 0.25 }],
  ['claude-fable-5', { ein: 10, aus: 50, lesen: 1 }],
  ['claude-mythos-5', { ein: 10, aus: 50, lesen: 1 }],
  ['claude-opus-5-5', { ein: 4, aus: 20, lesen: 0.2 }],
  ['claude-opus-5', { ein: 5, aus: 25, lesen: 0.5 }],
  // Opus 4 und 4.1 (abgekuendigt) kosteten noch 15/75.
  ['claude-opus-4-1', { ein: 15, aus: 75, lesen: 1.5 }],
  ['claude-opus-4-2025', { ein: 15, aus: 75, lesen: 1.5 }],
  ['claude-opus-4', { ein: 5, aus: 25, lesen: 0.5 }],
  ['claude-sonnet-5-5', { ein: 2, aus: 10, lesen: 0.1 }],
  ['claude-sonnet-5', { ein: 2, aus: 10, lesen: 0.2 }],
  ['claude-sonnet-4', { ein: 3, aus: 15, lesen: 0.3 }],
  ['claude-haiku-5-5', { ein: 0.1, aus: 0.5, lesen: 0.01 }],
  ['claude-haiku-4', { ein: 1, aus: 5, lesen: 0.1 }],
  ['claude-3-5-haiku', { ein: 0.8, aus: 4, lesen: 0.08 }],
  ['claude-3-haiku', { ein: 0.25, aus: 1.25, lesen: 0.03 }],
  ['claude-3-opus', { ein: 15, aus: 75, lesen: 1.5 }],
  ['claude-3', { ein: 3, aus: 15, lesen: 0.3 }],
]

// Haiku 5.5 kostet bei Anfragen ueber 100.000 Tokens das Fuenffache.
const HAIKU_55_GROSS: Preis = { ein: 0.5, aus: 2.5, lesen: 0.05 }

const ERSATZ: Preis = { ein: 4, aus: 20, lesen: 0.2 } // Opus 5.5

export function preisFuer(modell: string | undefined): { preis: Preis; bekannt: boolean } {
  const id = (modell ?? '').toLowerCase().replace(/^.*?(claude-)/, '$1')
  for (const [anfang, preis] of PREISE) {
    if (id.startsWith(anfang)) return { preis, bekannt: true }
  }
  return { preis: ERSATZ, bekannt: false }
}

/** Faktor fuers Cache-Schreiben gegenueber dem Eingabepreis. */
export const SCHREIB_FAKTOR = { '5m': 1.25, '1h': 2 } as const

export type Nutzung = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
  speed?: string
}

export const leer = (): Posten => ({ ein: 0, aus: 0, lesen: 0, schreiben: 0 })
export const summe = (p: Posten) => p.ein + p.aus + p.lesen + p.schreiben
export function addiere(a: Posten, b: Posten): Posten {
  return { ein: a.ein + b.ein, aus: a.aus + b.aus, lesen: a.lesen + b.lesen, schreiben: a.schreiben + b.schreiben }
}

/** Kosten einer Antwort zu Listenpreisen. */
export function kosten(modell: string | undefined, u: Nutzung): Posten {
  let { preis } = preisFuer(modell)
  const anfrage = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  if ((modell ?? '').includes('claude-haiku-5-5') && anfrage > 100_000) preis = HAIKU_55_GROSS
  const schnell = u.speed === 'fast' ? 2 : 1
  const geschrieben = u.cache_creation_input_tokens ?? 0
  const w1h = Math.min(geschrieben, u.cache_creation?.ephemeral_1h_input_tokens ?? 0)
  const w5m = geschrieben - w1h
  const m = schnell / 1e6
  return {
    ein: (u.input_tokens ?? 0) * preis.ein * m,
    aus: (u.output_tokens ?? 0) * preis.aus * m,
    lesen: (u.cache_read_input_tokens ?? 0) * preis.lesen * m,
    schreiben: (w5m * SCHREIB_FAKTOR['5m'] + w1h * SCHREIB_FAKTOR['1h']) * preis.ein * m,
  }
}

/** Kennzeichen am Anfang jeder Warmhalte-Nachricht. */
export const MARKE = '⟳ Warmhalten'

/** UTF-8-Laenge einer Zeichenkette in Bytes. */
export function utf8Laenge(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++ }
    else n += 3
  }
  return n
}

function textVon(inhalt: unknown): string | undefined {
  if (typeof inhalt === 'string') return inhalt
  if (Array.isArray(inhalt)) {
    for (const block of inhalt) {
      if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
        return String((block as { text?: unknown }).text ?? '')
      }
    }
  }
  return undefined // nur Werkzeug-Ergebnisse
}

/** Was das Protokoll über den Cache verrät, wenn die App selbst nichts meldet. */
export type Spur = {
  /** Zeitpunkt der letzten Antwort bzw. der letzten Zusammenfassung (ms). */
  at: number
  /** Größe der letzten Anfrage samt Antwort, also ungefähr der Cache. */
  tokens: number
  ttl?: '5m' | '1h'
  /** Nach der letzten Antwort wurde zusammengefasst: Cache ist neu aufzubauen. */
  kompaktiert: boolean
}

/** Zwischenstand eines Lesers, klein genug zum Speichern. */
export type LeserStand = {
  offset: number
  modell?: string
  spur?: Spur
  vorgaenger: boolean
  imPing: boolean
  normal: Posten
  ping: Posten
  pingAnzahl: number
  unbekannt: string[]
  zuletzt: [string, Posten, boolean][]
  /** Zeitpunkt der jüngsten gezählten Antwort (ms); Älteres ist eine Kopie. */
  bisAt?: number
}

/** So viele der letzten Antworten bleiben einzeln, damit gestreamte Teilzeilen einmal zählen. */
const ZULETZT = 6

/**
 * Liest eine Protokolldatei (.jsonl) stückweise mit und führt laufende Summen.
 * Gestreamte Teilzeilen derselben Antwort folgen aufeinander; die letzten
 * Antworten bleiben darum einzeln, und eine Wiederholung ersetzt ihren Beitrag.
 */
export class Leser {
  offset = 0
  modell?: string
  spur?: Spur
  /** Die Unterhaltung setzt eine andere fort (fortgesetzt oder abgespalten). */
  vorgaenger = false
  /**
   * Kennung der Unterhaltung, nur beim Hauptprotokoll gesetzt. Ein Seiten-Chat
   * oder Abzweig beginnt mit Zeilen des Ursprungs-Chats (andere sessionId):
   * Die hat jener bezahlt, nicht dieser.
   */
  eigeneId?: string
  private imPing = false
  private normal = leer()
  private ping = leer()
  private pingAnzahl = 0
  private unbekannt = new Set<string>()
  private zuletzt = new Map<string, { k: Posten; ping: boolean }>()
  /**
   * Zeitpunkt der jüngsten gezählten Antwort. Die App schreibt den bisherigen
   * Verlauf mitunter ein zweites Mal ans Ende des Protokolls (gleiche IDs,
   * gleiche Zeitstempel); was älter ist als das schon Gezählte, ist so eine Kopie.
   */
  private bisAt = 0

  static aus(st: LeserStand | undefined): Leser {
    const l = new Leser()
    if (!st || typeof st.offset !== 'number') return l
    l.offset = st.offset
    l.modell = st.modell
    l.spur = st.spur
    l.vorgaenger = !!st.vorgaenger
    l.imPing = !!st.imPing
    l.normal = { ...leer(), ...st.normal }
    l.ping = { ...leer(), ...st.ping }
    l.pingAnzahl = st.pingAnzahl || 0
    l.unbekannt = new Set(st.unbekannt ?? [])
    for (const [id, k, p] of st.zuletzt ?? []) l.zuletzt.set(id, { k, ping: p })
    l.bisAt = st.bisAt || 0
    return l
  }

  /** Zwischenstand zum Speichern; `letzte` begrenzt die einzeln gemerkten Antworten. */
  stand(letzte = ZULETZT): LeserStand {
    return {
      offset: this.offset,
      modell: this.modell,
      spur: this.spur,
      vorgaenger: this.vorgaenger,
      imPing: this.imPing,
      normal: this.normal,
      ping: this.ping,
      pingAnzahl: this.pingAnzahl,
      unbekannt: [...this.unbekannt],
      zuletzt: letzte > 0
        ? [...this.zuletzt].slice(-letzte).map(([id, e]) => [id, e.k, e.ping] as [string, Posten, boolean])
        : [],
      bisAt: this.bisAt,
    }
  }

  private buchen(id: string, modell: string | undefined, nutzung: Nutzung, ping: boolean) {
    const alt = this.zuletzt.get(id)
    if (alt) {
      // Dieselbe Antwort noch einmal (gestreamt): alten Beitrag ersetzen.
      if (alt.ping) this.ping = addiere(this.ping, minus(alt.k))
      else this.normal = addiere(this.normal, minus(alt.k))
      this.zuletzt.delete(id)
      ping = alt.ping
    }
    const k = kosten(modell, nutzung)
    if (!preisFuer(modell).bekannt) this.unbekannt.add(modell ?? '(ohne Namen)')
    if (ping) this.ping = addiere(this.ping, k)
    else this.normal = addiere(this.normal, k)
    this.zuletzt.set(id, { k, ping })
    while (this.zuletzt.size > ZULETZT) this.zuletzt.delete(this.zuletzt.keys().next().value!)
  }

  zeilen(text: string) {
    for (const zeile of text.split('\n')) {
      if (!zeile.trim()) continue
      let z: any
      try { z = JSON.parse(zeile) } catch { continue }
      if (this.eigeneId && typeof z?.sessionId === 'string' && z.sessionId !== this.eigeneId
        && z.type !== 'derived-from') continue
      if (z?.type === 'derived-from' && Array.isArray(z.sessions)) {
        if (z.sessions.some((x: any) => (x?.via === 'resume' || x?.via === 'fork') && x?.id && x.id !== z.sessionId)) {
          this.vorgaenger = true
        }
      } else if (z?.type === 'system' && z.subtype === 'compact_boundary') {
        const at = Date.parse(z.timestamp ?? '')
        if (Number.isFinite(at) && at >= this.bisAt) {
          this.spur = {
            at,
            tokens: Number(z.compactMetadata?.postTokens) || this.spur?.tokens || 0,
            ttl: this.spur?.ttl,
            kompaktiert: true,
          }
        }
      } else if (z?.type === 'user' && !z.isMeta) {
        const t = textVon(z.message?.content)
        // Die App stellt Plugin-Nachrichten einen Vorspann voran; darum am
        // Absender erkennen, sonst an der Marke irgendwo am Anfang.
        if (t !== undefined) {
          // 'cache-wacht' ist der frühere Name des Plugins (ältere Protokolle).
          // Mit Herkunftsangabe zählt nur sie: Eine selbst getippte Nachricht,
          // die das Zeichen enthält, ist kein Warmhalten.
          const o = z.origin
          this.imPing = o
            ? o.name === 'cache-keeper' || o.name === 'cache-wacht'
            : t.slice(0, 300).includes(MARKE)
          // Gezählt werden die Nachrichten, nicht die Antworten darauf (eine
          // Antwort mit Werkzeugaufruf besteht aus mehreren); Kopien nicht.
          const at = Date.parse(z.timestamp ?? '')
          if (this.imPing && !(Number.isFinite(at) && at < this.bisAt)) this.pingAnzahl++
        }
      } else if (z?.type === 'assistant') {
        const msg = z.message
        const id = msg?.id ?? z.uuid
        if (!msg?.usage || !id || msg.model === '<synthetic>') continue
        const at = Date.parse(z.timestamp ?? '')
        // Kopie eines schon gezählten Abschnitts: überspringen.
        if (Number.isFinite(at) && at < this.bisAt && !this.zuletzt.has(id)) continue
        this.buchen(id, msg.model, msg.usage, this.imPing)
        if (msg.model) this.modell = msg.model
        // Eine Kopie der letzten Antworten ersetzt nur ihren Beitrag; die
        // Restzeit-Spur (etwa "nach Zusammenfassung") bleibt.
        if (Number.isFinite(at) && at >= this.bisAt) {
          this.bisAt = at
          const u: Nutzung = msg.usage
          const w1 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0
          const w5 = u.cache_creation?.ephemeral_5m_input_tokens ?? 0
          this.spur = {
            at,
            tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
              + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
            ttl: w1 > 0 ? '1h' : w5 > 0 ? '5m' : this.spur?.ttl,
            kompaktiert: false,
          }
        }
      }
    }
  }

  /** Kosten getrennt nach normal und Warmhalten. */
  bilanz(): { normal: Posten; ping: Posten; pingAnzahl: number; unbekannt: string[] } {
    return { normal: this.normal, ping: this.ping, pingAnzahl: this.pingAnzahl, unbekannt: [...this.unbekannt] }
  }
}

function minus(p: Posten): Posten {
  return { ein: -p.ein, aus: -p.aus, lesen: -p.lesen, schreiben: -p.schreiben }
}

/** Kosten des Neuaufbaus und des Lesens fuer eine Cache-Groesse. */
export function neuaufbau(tokens: number, modell: string | undefined, ttl: '5m' | '1h') {
  let { preis } = preisFuer(modell)
  if ((modell ?? '').includes('claude-haiku-5-5') && tokens > 100_000) preis = HAIKU_55_GROSS
  const lesen = (tokens * preis.lesen) / 1e6
  return {
    neu: (tokens * preis.ein * SCHREIB_FAKTOR[ttl]) / 1e6,
    lesen,
    // Eine Warmhalte-Nachricht: ganzen Cache lesen, dazu grob 300 Tokens
    // Frage und Antwort neu in den Cache schreiben und 200 Tokens Antwort.
    auffrischen: lesen + (300 * preis.ein * SCHREIB_FAKTOR[ttl] + 200 * preis.aus) / 1e6,
  }
}

export function dollar(x: number): string {
  const s = x.toFixed(2)
  return `${s.replace('.', ',')} $`
}

export function dauer(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sek = s % 60
  const zz = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${zz(m)}:${zz(sek)}` : `${zz(m)}:${zz(sek)}`
}

export function uhrzeit(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function tausender(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')
}
