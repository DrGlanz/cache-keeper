import { atom, read, update } from 'claude-code'
import type {
  Elements, EngineInterface, Register, RenderChildren, RenderSurface, SessionPromptCache, Timer,
} from 'claude-code'

import type { Bericht, CacheStand, Halten } from '../types'
import {
  Leser, MARKE, addiere, dauer, dollar, leer, neuaufbau, summe, tausender, utf8Laenge, uhrzeit,
} from './preise'
import type { LeserStand, Spur } from './preise'

type $ = EngineInterface

const PANE = 'cache-keeper'
const MAX = 8
const STUECK = 1024 * 1024

const jetzt = atom({ plugin: 'cache-keeper', key: 'jetzt' } as const, 0)
const cache = atom({ plugin: 'cache-keeper', key: 'cache' } as const, null, { shape: 'cache-1' })
const halten = atom({ plugin: 'cache-keeper', key: 'halten' } as const, { an: false, anzahl: 0 } as Halten, { shape: 'halten-1' })
const bericht = atom({ plugin: 'cache-keeper', key: 'bericht' } as const, null, { shape: 'bericht-4' })
/** Wo das Lesen gerade steht bzw. woran es zuletzt scheiterte (fürs Seitenfenster). */
const diagnose = atom({ plugin: 'cache-keeper', key: 'diagnose' } as const, '')

const TEXTE = [
  'Ich überlege noch, bin gleich zurück.',
  'Gab es seit deiner letzten Meldung etwas Neues? Kurze Antwort genügt.',
  'Ich überlege noch.',
  'Bin noch nicht so weit, bitte kurz warten.',
]

// Laufzeitzustand des Moduls (beginnt bei jedem Neuladen von vorn).
let gestartet = false
let haupt: Leser | null = null
let hauptPfad = ''
// Kosten vor einem /clear: Claude Code fängt dann bei null an, die Summe nicht.
let vorClear = 0
let letzteSumme = 0
let ausstehendClear: { summe: number; von: string } | null = null
// Nur ein echtes /clear trägt die Kosten weiter, nicht /resume oder /branch.
let clearGemeldet = false
const agenten = new Map<string, { leser: Leser; name: string }>()
let zaehlenTimer: Timer | undefined
let haltenTimer: Timer | undefined
let laeuftZaehlen = false
let nochmal = false
let ohnePfad = 0
let stelle = ''

function schritt(s: string) {
  stelle = s
}
let hauptTurns = 0
/** Wann zuletzt ein Turn des Hauptchats begann. */
let turnSeit = 0
/** So lange gilt ein begonnener Turn höchstens als laufend (falls sein Ende nie gemeldet wurde). */
const TURN_MAX = 30 * 60_000
let startVersuche = 0
let letztesSpeichern = 0

// Cache-Stand und Warmhalten bleiben mit der Unterhaltung gespeichert: Beendet
// die App eine ruhende Sitzung und startet sie neu, kommen sie zurück.
async function merkeCache($: $, v: CacheStand | null) {
  await $.state.set({ plugin: 'cache-keeper', key: 'cache' }, { shape: 'cache-1', value: v }, { lasts: 'transcript' })
}
/** Ändert den Warmhalte-Zustand ohne verlorene Änderungen (update schreibt mit Versionsprüfung). */
async function merkeHalten($: $, aendern: (h: Halten) => Halten) {
  return update($, halten, aendern, { lasts: 'transcript' })
}

/** Cache-Stand aus dem Protokoll, wenn die App selbst (noch) nichts meldet. */
function ausSpur(s: Spur | undefined): CacheStand | null {
  if (!s || !s.tokens) return null
  const ttl = s.ttl ?? '1h'
  return {
    // Nach einer Zusammenfassung ist der alte Cache wertlos: gleich "kalt".
    expiresAt: s.kompaktiert ? s.at : s.at + (ttl === '1h' ? 60 : 5) * 60_000,
    ttl,
    isWarm: !s.kompaktiert,
    recacheTokens: s.tokens,
    geschaetzt: true,
  }
}

function stand(pc: SessionPromptCache | undefined): CacheStand | null {
  if (!pc) return null
  return {
    expiresAt: pc.expiresAt,
    ttl: pc.ttl,
    isWarm: pc.isWarm,
    recacheTokens: pc.recacheTokens,
    lastMissCauses: pc.lastMissCauses?.map(String),
  }
}

/** Gemerkter Lesestand einer Unterhaltung, damit ein Neustart nicht alles neu liest. */
type Gemerkt = {
  /** Fassung: Ältere Stände zählten kopierte Abschnitte doppelt und gelten nicht mehr. */
  v: 2
  at: number
  haupt: LeserStand
  agenten: Record<string, { name: string; stand: LeserStand }>
}

/** So viele Unterhaltungen behält das Plugin den Lesestand. */
const MERKEN_MAX = 30
/** Pause zwischen zwei Stücken, solange viel nachzulesen ist (schont den Rechner). */
const PAUSE_MS = 40
/** Beim Nachlesen alle so viele Stücke speichern und die Anzeige auffrischen. */
const ZWISCHENSTAND_ALLE = 32

function warten($: $, ms: number) {
  return new Promise<void>(fertig => { $.clock.after(ms, () => fertig()) })
}

/** Größte Zeile, die noch am Stück gelesen wird (Grenze der App: 4 MiB je Lesen). */
const ZEILE_MAX = 4 * 1024 * 1024

/**
 * Laufnummer und Lebenszeichen des Zähllaufs. Hängt ein Lauf (etwa weil ein
 * Zeitgeber nie auslöst), übernimmt nach PULS_MAX ein neuer; der alte bricht
 * beim nächsten Lebenszeichen ab.
 */
let lauf = 0
let pulsAt = 0
const PULS_MAX = 2 * 60_000

async function puls($: $, meinLauf: number) {
  if (meinLauf !== lauf) throw new Error('abgelöst')
  pulsAt = await $.clock.now()
}

/** Ob die Datei schon da ist; andere Lesefehler gehen weiter an den Aufrufer. */
async function gibtEs($: $, pfad: string) {
  try {
    await $.fs.stat(pfad)
    return true
  } catch (fehler) {
    if (/ENOENT/.test(String(fehler))) return false
    throw fehler
  }
}

/** Byte-Versatz hinter dem nächsten Zeilenumbruch ab `von`, oder -1, wenn keiner folgt. */
async function naechsteZeile($: $, pfad: string, von: number, size: number) {
  let pos = von
  while (pos < size) {
    const { base64 } = (await $.fs.read(pfad, { as: 'bytes', offset: pos, length: STUECK })) as { base64: string }
    const bytes = Uint8Array.fromBase64(base64)
    if (bytes.length === 0) return -1
    const i = bytes.indexOf(10)
    if (i >= 0) return pos + i + 1
    pos += bytes.length
  }
  return -1
}

/**
 * Liest neue Zeilen einer Protokolldatei ab dem gemerkten Versatz. Liefert
 * false, wenn die Datei kürzer geworden ist (dann von vorn lesen).
 */
async function nachlesen(
  $: $, pfad: string, leser: Leser, zwischendurch?: () => Promise<void>, meinLauf?: number,
) {
  const { size } = await $.fs.stat(pfad)
  if (size < leser.offset) return false
  let stuecke = 0
  while (leser.offset < size) {
    if (meinLauf !== undefined) await puls($, meinLauf)
    const text = await $.fs.read(pfad, { offset: leser.offset, length: STUECK })
    if (meinLauf !== undefined && meinLauf !== lauf) throw new Error('abgelöst')
    if (typeof text !== 'string' || text.length === 0) break
    const ende = text.lastIndexOf('\n')
    if (ende < 0) {
      // Eine Zeile länger als ein Stück (z. B. mit Bildern) oder die letzte,
      // noch nicht fertig geschriebene: Ende der Zeile byte-genau suchen.
      const naechste = await naechsteZeile($, pfad, leser.offset + STUECK, size)
      if (naechste < 0) break // noch nicht fertig geschrieben: beim nächsten Mal
      if (naechste - leser.offset <= ZEILE_MAX) {
        const lang = String(await $.fs.read(pfad, { offset: leser.offset, length: naechste - leser.offset }))
        if (meinLauf !== undefined && meinLauf !== lauf) throw new Error('abgelöst')
        leser.zeilen(lang)
      }
      leser.offset = naechste
      continue
    }
    const fertig = text.slice(0, ende + 1)
    leser.zeilen(fertig)
    leser.offset += utf8Laenge(fertig)
    if (size - leser.offset > STUECK) {
      // Viel nachzulesen (erster Start eines großen Chats): gedrosselt.
      stuecke++
      if (zwischendurch && stuecke % ZWISCHENSTAND_ALLE === 0) await zwischendurch()
      await warten($, PAUSE_MS)
    }
  }
  return true
}

/** Leser fürs Hauptprotokoll: kennt die eigene Kennung (aus dem Dateinamen). */
function hauptLeser(pfad: string, st?: LeserStand) {
  const l = Leser.aus(st)
  l.eigeneId = (pfad.split(/[\\/]/).pop() ?? '').replace(/\.jsonl$/, '')
  return l
}

/** Liest nur das Ende des Hauptprotokolls: genug für die Restzeit des Caches. */
async function endeLesen($: $, pfad: string): Promise<Leser> {
  const l = hauptLeser(pfad)
  const { size } = await $.fs.stat(pfad)
  l.offset = Math.max(0, size - STUECK)
  await nachlesen($, pfad, l)
  return l
}

/**
 * Kurzer Name einer Unterhaltung für Speicherschlüssel: der Dateiname ohne
 * Ordner. Ganze Pfade können länger sein als die 256 Zeichen, die ein
 * Schlüssel haben darf.
 */
function kurz(pfad: string) {
  return (pfad.split(/[\\/]/).pop() ?? pfad).replace(/\.jsonl$/, '').slice(-120)
}

function merkSchluessel(pfad: string) {
  return `lesen:${kurz(pfad)}`
}

async function lesestandLaden($: $, pfad: string): Promise<Gemerkt | undefined> {
  try {
    const g = (await $.store.get(merkSchluessel(pfad))) as Gemerkt | undefined
    return g && g.haupt && g.v === 2 ? g : undefined
  } catch {
    return undefined
  }
}

let indexAbgeglichen = false

/** Hält höchstens `behalten` gemerkte Unterhaltungen; die ältesten fliegen raus. */
async function aufraeumen($: $, index: Record<string, number>, behalten: number, ausser: string) {
  if (!indexAbgeglichen) {
    // Einmal je Start: Einträge, die im Verzeichnis fehlen (etwa weil zwei
    // Sitzungen gleichzeitig schrieben), als älteste aufnehmen.
    indexAbgeglichen = true
    for (const k of await $.store.keys()) {
      const id = k.startsWith('lesen:') ? k.slice(6) : k.startsWith('vorClear:') ? k.slice(9) : undefined
      if (id !== undefined && !(id in index)) index[id] = 0
    }
  }
  const alle = Object.entries(index).filter(([k]) => k !== ausser).sort((x, y) => y[1] - x[1])
  for (const [alt] of alle.slice(Math.max(0, behalten - 1))) {
    try { await $.store.delete(`lesen:${alt}`) } catch {}
    try { await $.store.delete(`vorClear:${alt}`) } catch {}
    delete index[alt]
  }
}

async function lesestandSpeichern($: $, pfad: string) {
  if (!haupt) return
  try {
    const g: Gemerkt = { v: 2, at: await $.clock.now(), haupt: haupt.stand(), agenten: {} }
    // Subagenten: Summen, Versatz und die letzten zwei Antworten (laufende
    // Antworten kommen in Teilzeilen); ohne Restzeit-Spur.
    for (const [datei, a] of agenten) {
      const { spur: _s, ...st } = a.leser.stand(2)
      g.agenten[datei] = { name: a.name, stand: st }
    }
    const index = ((await $.store.get('lesen-index')) ?? {}) as Record<string, number>
    const ich = kurz(pfad)
    // Erst aufräumen, dann schreiben: Ist der Speicher voll, scheitert sonst
    // jedes Schreiben, und aufgeräumt würde nie.
    await aufraeumen($, index, MERKEN_MAX, ich)
    index[ich] = g.at
    try {
      await $.store.set(merkSchluessel(pfad), g)
    } catch {
      // Kein Platz: die Hälfte der übrigen Einträge löschen und noch einmal.
      await aufraeumen($, index, Math.floor(MERKEN_MAX / 2), ich)
      await $.store.set(merkSchluessel(pfad), g)
    }
    await $.store.set('lesen-index', index)
    letztesSpeichern = g.at
  } catch {
    // Speichern ist nur eine Abkürzung für den nächsten Start.
  }
}

/** Restzeit aus dem Protokoll übernehmen, wenn die App nichts (Neueres) meldet. */
async function spurUebernehmen($: $, s: Spur | undefined) {
  const geschaetzt = ausSpur(s)
  if (!geschaetzt) return
  const c = await read($, cache)
  if (!c?.expiresAt || c.geschaetzt || geschaetzt.expiresAt! > c.expiresAt + 10 * 60_000) {
    await merkeCache($, geschaetzt)
    await scharfStellen($)
  }
}

/** Baut den Bericht aus dem bisher Gelesenen und Claude Codes eigener Summe. */
async function berichten($: $, transcriptPath: string, liest: boolean) {
  if (!haupt) return
  const hb = haupt.bilanz()
  const unbekannt = new Set(hb.unbekannt)
  const liste: Bericht['agenten'] = []
  for (const a of agenten.values()) {
    const b = a.leser.bilanz()
    for (const m of b.unbekannt) unbekannt.add(m)
    const usd = summe(addiere(b.normal, b.ping))
    if (usd > 0) liste.push({ name: a.name, usd })
  }
  liste.sort((x, y) => y.usd - x.usd)
  const agentenUsd = liste.reduce((s, a) => s + a.usd, 0)
  const protokollUsd = summe(hb.normal) + summe(hb.ping) + agentenUsd

  // Claude Codes eigene Zählung (wie /cost) enthält auch Zusammenfassungen,
  // Hintergrundanfragen und bei fortgesetzten Sitzungen deren Vorgänger.
  const engine = (await $.session.usage()).cost?.usd
  if (ausstehendClear) {
    // Claude Code fängt nach /clear bei null an: den alten Stand übernehmen.
    vorClear = ausstehendClear.summe
    if (transcriptPath) {
      try {
        await $.store.set(`vorClear:${kurz(transcriptPath)}`, vorClear)
        ausstehendClear = null
      } catch {
        // Beim nächsten Bericht erneut speichern.
      }
    }
  }
  const basis = Math.max(engine ?? 0, protokollUsd)
  letzteSumme = vorClear + basis
  const neu: Bericht = {
    haupt: hb.normal,
    ping: hb.ping,
    pingAnzahl: hb.pingAnzahl,
    agenten: liste,
    agentenUsd,
    gesamt: letzteSumme,
    modell: haupt.modell,
    unbekannteModelle: [...unbekannt],
    protokollUsd,
    // Solange noch gelesen wird, ist der Rest nicht aussagekräftig.
    rest: liest ? 0 : basis - protokollUsd,
    vorgaenger: haupt.vorgaenger,
    vorClear,
    liest,
  }
  await update($, bericht, () => neu)
}

async function zaehlen($: $) {
  if (laeuftZaehlen) {
    // Ein Lauf ohne Lebenszeichen seit PULS_MAX gilt als hängengeblieben.
    if ((await $.clock.now()) - pulsAt < PULS_MAX) {
      nochmal = true
      // Wächter: Hängt der laufende Lauf, löst ihn dieser spätere ab.
      spaeterZaehlen($, PULS_MAX + 1000)
      return
    }
  }
  const meinLauf = ++lauf
  laeuftZaehlen = true
  nochmal = false
  pulsAt = await $.clock.now()
  try {
    schritt('Protokoll suchen')
    const { transcriptPath } = await $.session.info()
    if (!transcriptPath) {
      // Direkt nach dem Start kennt die App das Protokoll manchmal noch nicht;
      // manche Sitzungen führen keins. Die Summe kennt die App trotzdem.
      if (!haupt) haupt = new Leser()
      if (ausstehendClear) {
        // Nach /clear: Der alte Chat steckt schon in „Vor /clear“ und darf
        // nicht noch einmal als laufender Chat zählen.
        haupt = new Leser()
        agenten.clear()
      }
      await berichten($, '', false)
      if (++ohnePfad <= 12) nochmal = true
      return
    }
    ohnePfad = 0
    if (!haupt || hauptPfad !== transcriptPath) {
      // /clear: die Kosten bis hier bleiben in der Summe (nur die Aufschlüsselung
      // beginnt neu), auch über ein früheres /clear hinweg. Die Summe hat
      // session.end festgehalten; sie gilt nur für den ersten Chat nach genau
      // dem Chat, in dem /clear getippt wurde.
      const nachClear = !!(haupt && clearGemeldet && ausstehendClear && ausstehendClear.von === hauptPfad)
      const warHaupt = !!haupt
      clearGemeldet = false
      if (!nachClear) {
        // Erster Start, Neustart, /resume, /branch: der Stand dieses Chats.
        ausstehendClear = null
        let v = 0
        try { v = Number(await $.store.get(`vorClear:${kurz(transcriptPath)}`)) || 0 } catch {}
        if (meinLauf !== lauf) return // inzwischen erneut gewechselt
        vorClear = v
      }
      // Bei einem Wechsel im laufenden Prozess gilt die Restzeit des alten
      // Chats nicht mehr; die des neuen kommt aus dessen Protokoll bzw. von der App.
      if (warHaupt) await merkeCache($, null)
      if (meinLauf !== lauf) return
      hauptPfad = transcriptPath
      agenten.clear()
      // Gemerkten Lesestand übernehmen: Dann ist nur Neues nachzulesen.
      schritt('Lesestand laden')
      const g = await lesestandLaden($, transcriptPath)
      haupt = hauptLeser(transcriptPath, g?.haupt)
      for (const [datei, a] of Object.entries(g?.agenten ?? {})) {
        agenten.set(datei, { name: a.name, leser: Leser.aus(a.stand) })
      }
      if (!g) {
        // Zum ersten Mal: Restzeit und Summe sofort aus dem Ende des Protokolls
        // und von Claude Code, die Aufschlüsselung danach im Hintergrund.
        schritt('Ende des Protokolls lesen')
        try { await spurUebernehmen($, (await endeLesen($, transcriptPath)).spur) } catch {}
      } else {
        await spurUebernehmen($, haupt.spur)
      }
      // Neuer Chat (Start, /clear, /resume): Warmhalten für diesen Chat planen.
      await scharfStellen($)
    }
    if (!(await gibtEs($, transcriptPath))) {
      // Neuer Chat vor der ersten Nachricht: noch nichts zu lesen.
      await berichten($, transcriptPath, false)
      try { await update($, diagnose, () => '') } catch {}
      return
    }
    const zwischendurch = async () => {
      if (meinLauf !== lauf) throw new Error('abgelöst')
      await berichten($, transcriptPath, true)
      await lesestandSpeichern($, transcriptPath)
    }
    if (meinLauf !== lauf) return
    schritt('Summe berechnen')
    await berichten($, transcriptPath, true)
    schritt('Hauptprotokoll lesen')

    const leser = haupt
    if (!(await nachlesen($, transcriptPath, leser, zwischendurch, meinLauf))) {
      haupt = hauptLeser(transcriptPath)
      await nachlesen($, transcriptPath, haupt, zwischendurch, meinLauf)
    }
    if (meinLauf !== lauf) return
    await spurUebernehmen($, haupt.spur)

    const ordner = transcriptPath.replace(/\.jsonl$/, '') + '/subagents'
    if (await $.fs.exists(ordner)) {
      let neuGelesen = 0
      for (const f of await $.fs.list(ordner)) {
        if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
        let a = agenten.get(f.name)
        if (!a) {
          let name = f.name.replace(/\.jsonl$/, '')
          try {
            const meta = JSON.parse(String(await $.fs.read(`${ordner}/${name}.meta.json`)))
            name = meta.description || meta.agentType || name
          } catch {}
          a = { leser: new Leser(), name }
          agenten.set(f.name, a)
        }
        if (f.size === a.leser.offset) continue
        const pfad = `${ordner}/${f.name}`
        if (!(await nachlesen($, pfad, a.leser, zwischendurch, meinLauf))) {
          a.leser = new Leser()
          await nachlesen($, pfad, a.leser, zwischendurch, meinLauf)
        }
        if (++neuGelesen % 10 === 0) await zwischendurch()
      }
    }

    if (meinLauf !== lauf) return
    schritt('Abschluss')
    await berichten($, transcriptPath, false)
    // Der Speicher ist eine Datei für alle Sitzungen: höchstens einmal je
    // Minute schreiben (große Lesevorgänge speichern zwischendurch ohnehin).
    if ((await $.clock.now()) - letztesSpeichern >= 60_000) await lesestandSpeichern($, transcriptPath)
    try { await update($, diagnose, () => '') } catch {}
  } catch (fehler) {
    if (meinLauf !== lauf) return // von einem neueren Lauf abgelöst
    try { await update($, diagnose, () => `bei „${stelle}“: ${String(fehler).slice(0, 300)}`) } catch {}
    // App noch nicht bereit oder Datei gerade nicht lesbar: gleich erneut versuchen,
    // nicht erst beim nächsten Anlass (der nach einem Neustart lange ausbleiben kann).
    nochmal = true
  } finally {
    if (meinLauf === lauf) {
      laeuftZaehlen = false
      if (nochmal) spaeterZaehlen($, 5000)
    }
  }
}

function spaeterZaehlen($: $, ms = 1500) {
  zaehlenTimer?.cancel()
  zaehlenTimer = $.clock.after(ms, () => void zaehlen($))
}

/** Vorlauf vor dem Ablauf: 5 min beim 1-Stunden-, 1 min beim 5-Minuten-Cache. */
function vorlauf(ttl: '5m' | '1h') {
  return ttl === '1h' ? 5 * 60_000 : 60_000
}

/** Wann die nächste Warmhalte-Nachricht gesendet wird. */
function sendezeit(c: CacheStand): number {
  return (c.expiresAt ?? 0) - vorlauf(c.ttl)
}

/** Mindestabstand zwischen zwei Warmhalte-Nachrichten. */
const ABSTAND_MIN = 2 * 60_000
/** Jede Planung bekommt eine Nummer; eine überholte stellt keinen Zeitgeber. */
let planNr = 0

/** Ersetzt den Zeitgeber, ohne dass zwei nebeneinander laufen. */
function stelleZeitgeber($: $, nr: number, ms: number) {
  if (nr !== planNr) return
  haltenTimer?.cancel()
  haltenTimer = $.clock.after(ms, () => void feuern($, nr))
}

/** Stellt den Zeitgeber für die nächste Warmhalte-Nachricht. */
async function scharfStellen($: $) {
  const nr = ++planNr
  haltenTimer?.cancel()
  haltenTimer = undefined
  const hl = await read($, halten)
  const c = await read($, cache)
  if (!hl.an || hl.anzahl >= MAX || !c?.expiresAt) return
  const nun = await $.clock.now()
  if (nun >= c.expiresAt) return
  stelleZeitgeber($, nr, Math.max(1000, sendezeit(c) - nun))
}

function feuern($: $, nr: number) {
  return feuernUngesichert($, nr).catch(() => {
    // Zustand nicht lesbar: in einer Minute erneut versuchen.
    stelleZeitgeber($, nr, 60_000)
  })
}

async function feuernUngesichert($: $, nr: number) {
  if (nr !== planNr) return
  const hl = await read($, halten)
  const c = await read($, cache)
  if (!hl.an || hl.anzahl >= MAX || !c?.expiresAt) return
  const nun = await $.clock.now()
  if (nun >= c.expiresAt) return // schon kalt: Senden lohnt nicht mehr
  // Ein Turn, dessen Ende seit TURN_MAX nicht gemeldet wurde, gilt als beendet.
  if (hauptTurns > 0 && nun - turnSeit > TURN_MAX) hauptTurns = 0
  if (hauptTurns > 0) {
    // Claude arbeitet gerade (und hält den Cache damit selbst warm): in 30 s
    // erneut prüfen. Nach dem Turn plant turn.complete ohnehin neu.
    stelleZeitgeber($, nr, 30_000)
    return
  }
  if (hl.letzteAt && nun - hl.letzteAt < ABSTAND_MIN) {
    // Gerade erst gesendet (etwa wenn die Antwort scheiterte): kurz warten.
    stelleZeitgeber($, nr, ABSTAND_MIN - (nun - hl.letzteAt))
    return
  }
  // Unmittelbar vor dem Senden den Stand der App frisch lesen: Zwischenfragen
  // und Zusammenfassungen ändern ihn ohne eigene Meldung.
  const pc = (await $.session.usage()).promptCache
  if (pc) {
    // Kalt oder gerade umgeschrieben (Zusammenfassung): Eine Nachricht würde
    // den Cache teuer neu aufbauen statt ihn aufzufrischen.
    if (!pc.isWarm || !pc.expiresAt || pc.recacheTokens === undefined) return
    if (pc.expiresAt > c.expiresAt + 5000) {
      // Inzwischen aufgefrischt: später senden.
      await merkeCache($, stand(pc))
      if (nr === planNr) await scharfStellen($)
      return
    }
  }
  if (nr !== planNr) return
  planNr++ // diese Planung ist verbraucht; die nächste stellt turn.complete
  haltenTimer = undefined
  const n = hl.anzahl + 1
  const satz = TEXTE[(n - 1) % TEXTE.length]
  // Frisch gegen den Schalter prüfen: Wurde gerade „Aus“ gedrückt, nichts senden.
  const neu = await merkeHalten($, x => (x.an ? { ...x, anzahl: n, letzteAt: nun } : x))
  if (!neu.an) return
  $.ui.toast(`⟳ Cache wird aufgefrischt (${n}/${MAX})`)
  try {
    await $.prompt.submit({
      text: `${MARKE} ${n}/${MAX} (automatisch): ${satz} Keine Aktion nötig, antworte in einem Satz.`,
    })
  } catch {
    $.ui.toast('Cache-Keeper: Nachricht konnte nicht gesendet werden')
    // Neu planen; der Mindestabstand verhindert eine schnelle Wiederholung.
    await scharfStellen($)
  }
}

let tickt = false
let takt: Timer | undefined

/** Sekundentakt für den Countdown. */
function taktStellen($: $) {
  takt?.cancel()
  takt = $.clock.every(1000, async () => {
    try {
      const t = await $.clock.now()
      await update($, jetzt, () => t)
    } catch {}
  })
}

async function starten($: $) {
  if (gestartet) return
  gestartet = true
  try {
    if (!tickt) {
      try {
        const t = await $.clock.now()
        await update($, jetzt, () => t)
      } catch {}
      taktStellen($)
      tickt = true
    }
    // Nach einem Neustart meldet die App bis zur nächsten Anfrage keinen Cache:
    // dann den gemerkten bzw. aus dem Protokoll geschätzten Stand behalten.
    const u = await $.session.usage()
    const s = stand(u.promptCache)
    if (s?.expiresAt) await merkeCache($, s)
    await scharfStellen($)
  } catch {
    // Die App ist noch nicht bereit (z. B. direkt nach einem Neustart): in
    // 2 s erneut, höchstens zwei Minuten lang; danach beim nächsten Anlass.
    // (Nie aus dem Zeichnen heraus: Dort darf das Plugin nichts speichern.)
    gestartet = false
    if (++startVersuche <= 60) $.clock.after(2000, () => void starten($))
  }
  void zaehlen($)
}

async function paneOeffnen($: $) {
  await $.ui.open({ id: PANE, title: 'Cache & Kosten' })
}

async function umschalten($: $, an?: boolean) {
  if (an !== undefined && (await read($, halten)).an === an) return
  const neu = await merkeHalten($, hl => ({ ...hl, an: an ?? !hl.an, anzahl: 0 }))
  await scharfStellen($)
  return neu
}

const HEX: Record<string, string> = { success: '#2f8f5b', warning: '#c48a12', error: '#c0392b' }

/** Countdown-Ring als SVG (nur Oberflächen mit Vektorgrafik). */
function ringSvg(anteil: number, farbe: string): string {
  const u = 2 * Math.PI * 27
  const bogen = anteil > 0.005
    ? `<circle cx="32" cy="32" r="27" fill="none" stroke="${HEX[farbe] ?? '#2f8f5b'}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${u.toFixed(2)}" stroke-dashoffset="${(u * (1 - anteil)).toFixed(2)}" transform="rotate(-90 32 32)"/>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="27" fill="none" stroke="rgba(128,128,128,0.22)" stroke-width="7"/>${bogen}</svg>`
}

function farbeFuer(c: CacheStand | null, nun: number) {
  if (!c?.expiresAt || nun >= c.expiresAt) return 'error'
  return c.expiresAt - nun < 10 * 60_000 ? 'warning' : 'success'
}

/** Die Leiste über dem Eingabefeld. */
/** Die Elemente, die eine Oberfläche zum Zeichnen bereitstellt. */
type Elemente = Elements[RenderSurface]

async function leiste($: $, Box: Elemente['Box'], Text: Elemente['Text'], Button: Elemente['Button']) {
  const nun = await read($, jetzt)
  const c = await read($, cache)
  const b = await read($, bericht)
  const hl = await read($, halten)
  const farbe = farbeFuer(c, nun)
  const kalt = !c?.expiresAt || nun >= c.expiresAt
  const nb = c?.recacheTokens && b ? neuaufbau(c.recacheTokens, b.modell, c.ttl) : undefined
  const unsicher = (b?.unbekannteModelle.length ?? 0) > 0

  const teile: string[] = []
  teile.push(c?.expiresAt ? (kalt ? 'Cache kalt' : `Cache ${dauer(c.expiresAt - nun)}`) : 'Cache –')
  if (b) teile.push(`Sitzung ${dollar(b.gesamt)}${unsicher ? ' ⚠' : ''}`)
  if (nb && !kalt) teile.push(`Auffrischen ≈ ${dollar(nb.auffrischen)}`)
  if (nb) teile.push(kalt ? `Neuaufbau fällig ≈ ${dollar(nb.neu)}` : `Neuaufbau ≈ ${dollar(nb.neu)}`)
  if (hl.an) teile.push(`Warmhalten an ${hl.anzahl}/${MAX}`)

  return (
    <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="nowrap" width="100%">
      <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        <Text wrap="truncate-end" maxLines={1} tabular color={farbe === 'success' ? undefined : farbe}>
          <Text color={farbe}>●</Text>
          {`  ${teile.join('  ·  ')}`}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Button key="details" label="Details" onPress={() => paneOeffnen($)} />
      </Box>
    </Box>
  )
}

export const register: Register = on => {
  on('session.end', async ($, e, next) => {
    // Lesestand für den nächsten Start sichern (sonst höchstens minütlich).
    try {
      if (haupt && hauptPfad) await lesestandSpeichern($, hauptPfad)
    } catch {}
    // Ein laufender Zähllauf gehört zum alten Chat: ablösen, damit er nichts
    // mehr in Anzeige oder Summe schreibt.
    lauf++
    laeuftZaehlen = false
    clearGemeldet = e.reason === 'clear'
    if (clearGemeldet) {
      // Die Summe jetzt festhalten, solange die App noch für den alten Chat zählt.
      try {
        if (haupt) await berichten($, hauptPfad, false)
      } catch {}
      ausstehendClear = { summe: letzteSumme, von: hauptPfad }
    } else {
      ausstehendClear = null
    }
    // Der Zeitplan gehört zum alten Chat.
    planNr++
    haltenTimer?.cancel()
    haltenTimer = undefined
    hauptTurns = 0
    return next(e)
  })

  // /clear und /resume im laufenden Prozess: sofort den neuen Chat lesen,
  // damit die Leiste nicht bis zum ersten Turn den alten zeigt.
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    if (r.id) spaeterZaehlen($, 200)
    return r
  })

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'cache',
        description: 'Cache & Kosten anzeigen; "/cache warm an" bzw. "aus" schaltet das Warmhalten',
      })
    } catch {}
    await starten($)
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    try {
      await starten($)
      // Steht der Countdown (die App hat den Takt einmal abgelehnt): neu stellen.
      if (tickt && (await $.clock.now()) - (await read($, jetzt)) > 5000) taktStellen($)
      if (e.changed.includes('promptCache')) {
        const s = stand(e.promptCache)
        if (s?.expiresAt) {
          await merkeCache($, s)
          await scharfStellen($)
        }
      }
      if (e.changed.includes('cost') || e.changed.includes('promptCache')) spaeterZaehlen($)
    } catch {}
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      hauptTurns++
      turnSeit = await $.clock.now()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (!(e as { agentId?: string }).agentId) {
      hauptTurns = Math.max(0, hauptTurns - 1)
      // Auch wenn die Anfrage scheiterte und die App keinen neuen Cache meldet:
      // das Warmhalten wieder planen.
      if (hauptTurns === 0) {
        try { await scharfStellen($) } catch {}
      }
    }
    spaeterZaehlen($)
    return r
  })

  // Schreibt der Mensch selbst, beginnt die Zählung von vorn: am Eingabefeld
  // (composer), in der Desktop-App (sdk) oder vom Handy (bridge).
  on('prompt.submit', async ($, e, next) => {
    const k = e.origin.kind
    if (k === 'composer' || k === 'sdk' || k === 'bridge') {
      const hl = await read($, halten)
      if (hl.anzahl > 0) {
        await merkeHalten($, x => ({ ...x, anzahl: 0 }))
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'cache' }, async ($, e) => {
    const a = e.args.trim().toLowerCase()
    if (/^warm\s+an$/.test(a)) {
      await umschalten($, true)
      return { text: `Warmhalten an: höchstens ${MAX} Nachrichten, je kurz vor Ablauf des Caches.` }
    }
    if (/^warm\s+aus$/.test(a)) {
      await umschalten($, false)
      return { text: 'Warmhalten aus.' }
    }
    await paneOeffnen($)
    return { text: 'Fenster „Cache & Kosten“ geöffnet. Warmhalten: /cache warm an | aus' }
  })

  // Leiste: eine einzige Zeile. Links die Kurzinfo, die bei Platzmangel hinten
  // abgeschnitten wird; rechts immer der Details-Knopf. Nie ein Umbruch.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    try {
      return await leiste($, Box, Text, Button)
    } catch {
      // Lieber eine Hinweiszeile als eine fehlende Leiste.
      return (
        <Box flexDirection="row" alignItems="center" gap="sm" flexWrap="nowrap" width="100%">
          <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
            <Text wrap="truncate-end" maxLines={1} dimColor>●  Cache-Keeper: Daten werden gelesen …</Text>
          </Box>
          <Box flexShrink={0}>
            <Button key="details" label="Details" onPress={() => paneOeffnen($)} />
          </Box>
        </Box>
      )
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const Svg = 'Svg' in els ? els.Svg : undefined
    const nun = await read($, jetzt)
    const c = await read($, cache)
    const b = await read($, bericht)
    const hl = await read($, halten)
    const dg = await read($, diagnose)
    const farbe = farbeFuer(c, nun)

    const ttlMs = c?.ttl === '5m' ? 5 * 60_000 : 60 * 60_000
    const rest = c?.expiresAt ? c.expiresAt - nun : 0
    const anteil = Math.max(0, Math.min(1, rest / ttlMs))
    const kalt = !c?.expiresAt || rest <= 0
    const nb = c?.recacheTokens && b ? neuaufbau(c.recacheTokens, b.modell, c.ttl) : undefined
    const naechste = hl.an && hl.anzahl < MAX && c?.expiresAt && !kalt ? sendezeit(c) : undefined
    const k = b?.haupt ?? leer()

    const karte = (titel: string, ...inhalt: RenderChildren[]) => (
      <Box flexDirection="column" gap="xs" borderStyle="round" borderColor="subtle" paddingX="sm" paddingY="xs">
        <Text weight="semibold">{titel}</Text>
        {inhalt}
      </Box>
    )
    const zeile = (l: string, r: string, art: 'normal' | 'klein' | 'fett' = 'normal') => (
      <Box flexDirection="row" justifyContent="space-between" gap="sm">
        <Text dimColor={art === 'klein'} weight={art === 'fett' ? 'semibold' : undefined} wrap="truncate-end">
          {art === 'klein' ? `  ${l}` : l}
        </Text>
        <Box flexShrink={0}>
          <Text tabular dimColor={art === 'klein'} weight={art === 'fett' ? 'semibold' : undefined} wrap="clip">{r}</Text>
        </Box>
      </Box>
    )
    const balken = (
      <Box flexDirection="row" width="100%">
        {anteil > 0 && <Box flexGrow={anteil} backgroundColor={farbe}><Text size="caption"> </Text></Box>}
        {anteil < 1 && <Box flexGrow={1 - anteil} backgroundColor="subtle"><Text size="caption"> </Text></Box>}
      </Box>
    )
    const kaestchen = (
      <Box flexDirection="row" gap="xs">
        {Array.from({ length: MAX }, (_, i) => (
          <Box backgroundColor={i < hl.anzahl ? 'success' : 'rgba(128,128,128,0.22)'} paddingX="sm">
            <Text size="caption"> </Text>
          </Box>
        ))}
      </Box>
    )
    const zeitBlock = (
      <Box flexDirection="column">
        <Text size="title" weight="bold" tabular color={farbe}>
          {c?.expiresAt ? (kalt ? 'kalt' : dauer(rest)) : '–'}
        </Text>
        <Text dimColor size="footnote">
          {c?.expiresAt ? (kalt ? `abgelaufen ${uhrzeit(c.expiresAt)}` : `läuft ab ${uhrzeit(c.expiresAt)}`) : 'noch keine Antwort'}
        </Text>
        <Text dimColor size="footnote">
          {`Lebensdauer ${c?.ttl === '5m' ? '5 min' : '1 h'}${c?.geschaetzt ? ' · aus Protokoll geschätzt' : ''}`}
        </Text>
      </Box>
    )

    return (
      <Box flexDirection="column" gap="sm" padding="sm">
        {Svg ? (
          <Box flexDirection="row" gap="md" alignItems="center">
            <Svg source={ringSvg(anteil, farbe)} alt={`Restzeit ${Math.round(anteil * 100)} Prozent`} width={64} height={64} />
            {zeitBlock}
          </Box>
        ) : (
          <Box flexDirection="column" gap="xs">{zeitBlock}{balken}</Box>
        )}

        {karte('Cache-Kosten',
          nb && c?.recacheTokens ? (
            <Box flexDirection="column">
              {zeile('Im Cache', `${tausender(c.recacheTokens)} Tok.`, 'klein')}
              {zeile('Auffrischen', dollar(nb.auffrischen))}
              {zeile('Neuaufbau', dollar(nb.neu), 'fett')}
            </Box>
          ) : <Text dimColor>noch nicht bekannt</Text>,
          c?.lastMissCauses?.length
            ? <Text dimColor size="footnote">{`Letzter Fehltreffer: ${c.lastMissCauses.join(', ')}`}</Text>
            : null,
        )}

        {karte('Warmhalten',
          <Box flexDirection="row" gap="sm" alignItems="center" justifyContent="space-between">
            <Box flexDirection="row" gap="xs">
              <Button key="halten-aus" label="Aus" variant={hl.an ? 'secondary' : 'primary'} onPress={() => umschalten($, false)} />
              <Button key="halten-an" label="An" variant={hl.an ? 'primary' : 'secondary'} onPress={() => umschalten($, true)} />
            </Box>
            <Text tabular dimColor>{`${hl.anzahl}/${MAX}`}</Text>
          </Box>,
          kaestchen,
          <Text dimColor size="footnote">
            {naechste
              ? `Nächste Nachricht um ${uhrzeit(naechste)}, falls du bis dahin nichts schreibst.`
              : hl.an && hl.anzahl >= MAX
                ? 'Obergrenze erreicht. Schreibst du selbst, beginnt die Zählung neu.'
                : `Schickt ${vorlauf(c?.ttl ?? '1h') / 60_000} min vor Ablauf eine kurze Nachricht, höchstens ${MAX}×, je ≈ ${nb ? dollar(nb.auffrischen) : 'ein paar Cent'}.`}
          </Text>,
        )}

        {karte('Kosten (API-Preise)',
          b ? (
            <Box flexDirection="column">
              {zeile('Hauptchat', dollar(summe(k)))}
              {zeile('Eingabe', dollar(k.ein), 'klein')}
              {zeile('Ausgabe', dollar(k.aus), 'klein')}
              {zeile('Cache lesen', dollar(k.lesen), 'klein')}
              {zeile('Cache schreiben', dollar(k.schreiben), 'klein')}
              {b.pingAnzahl > 0 && zeile(`Warmhalten (${b.pingAnzahl}×)`, dollar(summe(b.ping)))}
              {b.agenten.length === 0
                ? zeile('Subagenten', 'keine', 'klein')
                : b.agenten.slice(0, 12).map(a => zeile(a.name, dollar(a.usd)))}
              {b.agenten.length > 12 && zeile(`… ${b.agenten.length - 12} weitere`, dollar(b.agenten.slice(12).reduce((s, a) => s + a.usd, 0)))}
              {b.rest >= 0.005 && zeile(
                b.vorgaenger ? 'Vorgänger-Sitzung, Zusammenfassungen, Hintergrund' : 'Zusammenfassungen, Hintergrund',
                dollar(b.rest))}
              {b.vorClear >= 0.005 && zeile('Vor /clear', dollar(b.vorClear))}
              {zeile('Summe', dollar(b.gesamt), 'fett')}
            </Box>
          ) : <Text dimColor>wird gelesen …</Text>,
          b?.liest
            ? <Text dimColor size="footnote">Die Aufschlüsselung wird im Hintergrund berechnet. Bei großen Chats dauert das beim ersten Mal eine Weile; die Summe stimmt schon.</Text>
            : null,
          b && b.unbekannteModelle.length > 0
            ? <Text color="warning" size="footnote">{`⚠ Preis unbekannt für ${b.unbekannteModelle.join(', ')}. Wie Opus 5.5 gerechnet, Summe darum nur ungefähr.`}</Text>
            : null,
        )}
        {dg ? <Text color="warning" size="footnote">{`Lesefehler: ${dg}`}</Text> : null}
        <Text dimColor size="footnote">
          {`Schätzung aus Token-Zahlen × Listenpreis${b?.modell ? ` (${b.modell})` : ''}, keine Rechnung.`}
        </Text>
      </Box>
    )
  })
}
