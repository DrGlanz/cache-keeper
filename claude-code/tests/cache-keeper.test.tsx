import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { Leser, kosten, neuaufbau, summe } from '../hooks/preise'

const MIN = 60_000

// Ein kleines Sitzungsprotokoll: eine normale Antwort (zweimal gestreamt,
// zählt einmal) und eine Antwort auf eine Warmhalte-Nachricht.
const PROTOKOLL = [
  { type: 'user', message: { role: 'user', content: 'Hallo' } },
  { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000 } } },
  { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000, cache_creation: { ephemeral_1h_input_tokens: 100000, ephemeral_5m_input_tokens: 0 } } } },
  { type: 'user', origin: { kind: 'plugin', name: 'cache-keeper' }, message: { role: 'user', content: 'The cache-keeper plugin sent a message: ⟳ Warmhalten 1/8 (automatisch): Ich überlege noch.' } },
  { type: 'assistant', message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 2, output_tokens: 50, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 } } },
].map(z => JSON.stringify(z)).join('\n') + '\n'

test('Preise: Opus 5.5 mit 1-Stunden-Cache', () => {
  const k = kosten('claude-opus-5-5', {
    input_tokens: 1_000_000, output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000,
    cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
  })
  expect(k.ein).toBe(4)
  expect(k.aus).toBe(20)
  expect(Math.abs((k.lesen) - (0.2)) < 1e-9).toBe(true)
  expect(k.schreiben).toBe(8)
  // Ohne Angabe der Lebensdauer gilt das Schreiben als 5-Minuten-Cache.
  expect(kosten('claude-opus-5-5', { cache_creation_input_tokens: 1_000_000 }).schreiben).toBe(5)
  const nb = neuaufbau(135_000, 'claude-opus-5-5', '1h')
  expect(Math.abs((nb.neu) - (1.08)) < 1e-9).toBe(true)
  expect(Math.abs((nb.lesen) - (0.027)) < 1e-9).toBe(true)
})

test('Protokoll: gleiche Antwort zählt einmal, Warmhalten getrennt', () => {
  const l = new Leser()
  l.zeilen(PROTOKOLL)
  const b = l.bilanz()
  expect(b.pingAnzahl).toBe(1)
  // m1: 10 Ein, 1000 Aus, 100.000 x 1h-Schreiben
  expect(Math.abs((summe(b.normal)) - ((10 * 4 + 1000 * 20 + 100000 * 8) / 1e6)) < 1e-9).toBe(true)
  expect(Math.abs((summe(b.ping)) - ((2 * 4 + 50 * 20 + 100000 * 0.2) / 1e6)) < 1e-9).toBe(true)
})

function welt(on: On, jetzt: number, restMin = 47, protokoll = PROTOKOLL, ohneCache = false) {
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 100000 },
      rateLimits: [],
      promptCache: ohneCache ? undefined : { isWarm: true, ttl: '1h', expiresAt: jetzt + restMin * MIN, recacheTokens: 135000 },
    },
  }) as never)
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: protokoll.length * 2, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const bytes = new TextEncoder().encode(protokoll)
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(bytes.slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  return uhr
}

const LEISTE = {
  plugin: 'cache-keeper',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3 },
} as const

const PANE = {
  plugin: 'cache-keeper', component: 'Pane', requestId: 'cache-keeper',
  props: { title: 'Cache & Kosten', isFocused: false, bodyColumns: 36, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

test('Leiste: eine Zeile mit Restzeit, Kosten, Neuaufbau und Details-Knopf', async ($, on) => {
  const uhr = welt(on, 1_000_000)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...LEISTE, surface } as never)
    const zeile = (await ui.find({ type: 'Text', text: /^●/ }))?.text ?? ''
    expect(zeile).toMatch(/^●  Cache 4[67]:\d\d  ·  Sitzung 0,8\d \$  ·  Auffrischen ≈ 0,03 \$  ·  Neuaufbau ≈ 1,08 \$$/)
    expect(await ui.find({ type: 'Button', key: 'details' })).toBeDefined()
    await ui.unmount()
  }
})

test('Warmhalten schickt kurz vor Ablauf eine Nachricht und zählt mit', async ($, on) => {
  const uhr = welt(on, 1_000_000, 6)
  const gesendet: string[] = []
  on('prompt.submit', (_, e) => {
    gesendet.push(e.text)
    return { text: e.text } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await fenster.press({ key: 'halten-an' })
  expect(gesendet.length).toBe(0)

  // 6 min Rest: Nachricht 5 min vor Ablauf, also nach 1 min.
  await uhr.advance(50_000)
  expect(gesendet.length).toBe(0)
  await uhr.advance(15_000)
  expect(gesendet.length).toBe(1)
  expect(gesendet[0]).toMatch(/^⟳ Warmhalten 1\/8 \(automatisch\): .* Keine Aktion nötig/)
  await fenster.unmount()
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Warmhalten an 1\/8$/)
  await leiste.unmount()
})

test('Seitenfenster zeichnet sich auf jeder Oberfläche', async ($, on) => {
  const uhr = welt(on, 1_000_000)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface } as never)
    expect((await ui.find({ type: 'Text', text: /^4[67]:\d\d$/ }))?.text).toMatch(/^4[67]:\d\d$/)
    expect((await ui.find({ type: 'Text', text: /^1,08 \$$/ }))?.text).toBe('1,08 $')
    if (surface === 'desktop') expect(await ui.find({ type: 'Svg' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'halten-an' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'halten-aus' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: 'Summe' }))?.text).toBe('Summe')
    await ui.unmount()
  }
})

test('Unbekanntes Modell: kein Absturz, Warnung und Ersatzpreis', () => {
  const l = new Leser()
  l.zeilen(JSON.stringify({ type: 'assistant', message: { id: 'x', model: 'claude-zukunft-9', usage: { input_tokens: 1_000_000 } } }) + '\n')
  const b = l.bilanz()
  expect(b.unbekannt).toEqual(['claude-zukunft-9'])
  expect(summe(b.normal)).toBe(4)
})

test('Haiku 5.5 über 100.000 Tokens kostet das Fünffache', () => {
  expect(kosten('claude-haiku-5-5', { input_tokens: 50_000 }).ein).toBe(0.005)
  expect(Math.abs(kosten('claude-haiku-5-5', { input_tokens: 200_000 }).ein - 0.1) < 1e-12).toBe(true)
})

test('An/Aus im Seitenfenster schaltet, die Leiste zeigt es an', async ($, on) => {
  welt(on, 1_000_000)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect((await fenster.find({ type: 'Button', key: 'halten-aus' }))?.props.variant).toBe('primary')
  await fenster.press({ key: 'halten-an' })
  expect((await fenster.find({ type: 'Button', key: 'halten-an' }))?.props.variant).toBe('primary')
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Warmhalten an 0\/8$/)
  await fenster.press({ key: 'halten-aus' })
  expect((await fenster.find({ type: 'Button', key: 'halten-aus' }))?.props.variant).toBe('primary')
  await leiste.unmount()
  await fenster.unmount()
})

test('Nach einem Neustart ohne Meldung der App: Restzeit aus dem Protokoll geschaetzt', async ($, on) => {
  const jetzt = Date.parse('2026-12-10T08:00:00Z')
  // Letzte Antwort vor 19 Minuten, 1-Stunden-Cache: noch 41 Minuten.
  const protokoll = PROTOKOLL + JSON.stringify({
    type: 'assistant', timestamp: '2026-12-10T07:41:00Z',
    message: { id: 'm3', model: 'claude-fable-5-2', usage: { input_tokens: 5, output_tokens: 995, cache_read_input_tokens: 99000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 } } },
  }) + '\n'
  const uhr = welt(on, jetzt, 47, protokoll, true)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/^●  Cache 40:\d\d  ·  Sitzung/)
  await leiste.unmount()
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect(await fenster.find({ type: 'Text', text: /aus Protokoll geschätzt/ })).toBeDefined()
  expect((await fenster.find({ type: 'Text', text: /^101\.000 Tok\.$/ }))?.text).toBe('101.000 Tok.')
  await fenster.unmount()
})

test('Nach einer Zusammenfassung gilt der Cache als kalt', async ($, on) => {
  const jetzt = Date.parse('2026-12-10T08:00:00Z')
  const protokoll = PROTOKOLL + [
    { type: 'assistant', timestamp: '2026-12-10T07:50:00Z', message: { id: 'm3', model: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 280000 } } },
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-10T07:55:00Z', compactMetadata: { preTokens: 280000, postTokens: 20000 } },
  ].map(z => JSON.stringify(z)).join('\n') + '\n'
  const uhr = welt(on, jetzt, 47, protokoll, true)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Cache kalt .*Neuaufbau fällig ≈ 0,16 \$/)
  await leiste.unmount()
})

test('Summe folgt Claude Codes eigener Zählung; der Rest steht als eigene Zeile', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let usd = 5
  let pfad = '/t/a.jsonl'
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd },
      promptCache: { isWarm: true, ttl: '1h', expiresAt: jetzt + 47 * MIN, recacheTokens: 135000 } },
  }) as never)
  on('session.info', () => ({ value: { transcriptPath: pfad } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: PROTOKOLL.length * 2, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)

  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 5,00 \$/)
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect(await fenster.find({ type: 'Text', text: 'Zusammenfassungen, Hintergrund' })).toBeDefined()

  // /resume in einen anderen Chat: nichts wird mitgenommen.
  pfad = '/t/r.jsonl'
  usd = 2
  await $.session.end({ reason: 'resume', sessionId: 'a', resume: {} } as never)
  await $.session.measure({ context: { tokens: 1 }, rateLimits: [], cost: { usd }, changed: ['cost'] } as never)
  await uhr.advance(3000)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 2,00 \$/)
  expect(await fenster.find({ type: 'Text', text: 'Vor /clear' })).toBeUndefined()

  // /clear: neue Protokolldatei, Claude Code faengt bei null an. Die Summe nicht.
  await $.session.end({ reason: 'clear', sessionId: 'r', resume: {} } as never)
  pfad = '/t/b.jsonl'
  usd = 0.1
  await $.session.measure({ context: { tokens: 1 }, rateLimits: [], cost: { usd }, changed: ['cost'] } as never)
  await uhr.advance(3000)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 2,8\d \$/)
  expect(await fenster.find({ type: 'Text', text: 'Vor /clear' })).toBeDefined()
  await leiste.unmount()
  await fenster.unmount()
})

test('Warmhalte-Antworten werden auch ohne Absender an der Marke erkannt (auch vom alten Namen)', () => {
  const l = new Leser()
  l.zeilen([
    { type: 'user', message: { role: 'user', content: 'Der Plugin-Vorspann: ⟳ Warmhalten 1/8 (automatisch): Ich überlege noch.' } },
    { type: 'assistant', message: { id: 'a', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'user', origin: { kind: 'plugin', name: 'cache-wacht' }, message: { role: 'user', content: 'x' } },
    { type: 'assistant', message: { id: 'b', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'user', message: { role: 'user', content: 'Normale Frage' } },
    { type: 'assistant', message: { id: 'c', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
  ].map(z => JSON.stringify(z)).join('\n') + '\n')
  expect(l.bilanz().pingAnzahl).toBe(2)
})

test('Ist die App beim Start noch nicht bereit, erscheint die Leiste trotzdem', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => { throw new Error('noch nicht bereit') })
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: PROTOKOLL.length * 2, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect(await leiste.find({ type: 'Button', key: 'details' })).toBeDefined()
  // Die echte Leiste (noch ohne Restzeit), nicht die Notzeile eines Fehlers.
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/^●  Cache –/)
  expect(await leiste.find({ type: 'Text', text: /Daten werden gelesen/ })).toBeUndefined()
  await leiste.unmount()
})

test('Nach einem Neustart liest das Plugin nur Neues, nicht das ganze Protokoll', async ($, on) => {
  const jetzt = 1_000_000
  const vorher = new Leser()
  vorher.zeilen(PROTOKOLL)
  vorher.offset = new TextEncoder().encode(PROTOKOLL).length
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on, { 'lesen:s': { v: 2, at: 0, haupt: vorher.stand(), agenten: {} } })
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [],
    promptCache: { isWarm: true, ttl: '1h', expiresAt: jetzt + 47 * MIN, recacheTokens: 135000 } } }) as never)
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } }) as never)
  const groesse = new TextEncoder().encode(PROTOKOLL).length
  on('fs.stat', () => ({ value: { kind: 'file', size: groesse, mtimeMs: 0, isLink: false } }) as never)
  const gelesenAb: number[] = []
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    gelesenAb.push(off)
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  // Alles schon gelesen: keine einzige Leseanfrage nötig.
  expect(gelesenAb.length).toBe(0)
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect(await fenster.find({ type: 'Text', text: 'Warmhalten (1×)' })).toBeDefined()
  expect(await fenster.find({ type: 'Text', text: /im Hintergrund berechnet/ })).toBeUndefined()
  await fenster.unmount()
})

test('Kennt die App das Protokoll beim Start noch nicht, holt das Plugin es kurz danach nach', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd: 3 } } }) as never)
  let bereit = false
  let gelesen = 0
  on('session.info', () => ({ value: { transcriptPath: bereit ? '/t/s.jsonl' : undefined } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(PROTOKOLL).length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    gelesen++
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(1000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  // Die Summe kennt die App auch ohne Protokoll.
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 3,00 \$/)
  expect(gelesen).toBe(0)
  bereit = true
  await uhr.advance(6000)
  expect(gelesen > 0).toBe(true)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 3,00 \$/)
  await leiste.unmount()
})

test('Sehr lange Pfade (über 256 Zeichen) gehen nicht in Speicherschlüssel ein', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  const schluessel: string[] = []
  on('store.get', (_, e) => {
    const k = (e as { key: string }).key
    schluessel.push(k)
    if (k.length > 256) throw new Error('the key is over the 256 limit')
    return { value: undefined } as never
  })
  on('store.set', (_, e) => {
    const k = (e as { key: string }).key
    schluessel.push(k)
    if (k.length > 256) throw new Error('the key is over the 256 limit')
    return { value: { isSet: true, version: 1 } } as never
  })
  on('store.delete', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd: 7 } } }) as never)
  const lang = 'C:/Users/x/AppData/Local/' + 'sehr-langer-ordnername/'.repeat(12) + '0a1b2c3d-1111-4222-8333-944455556666.jsonl'
  on('session.info', () => ({ value: { transcriptPath: lang } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(PROTOKOLL).length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 7,00 \$/)
  expect(schluessel.every(k => k.length <= 256)).toBe(true)
  expect(schluessel).toContain('lesen:0a1b2c3d-1111-4222-8333-944455556666')
  await leiste.unmount()
})

// ---- Doppelte Abschnitte, lange Zeilen, Chatwechsel, voller Speicher ----

const T0 = Date.parse('2026-12-10T10:00:00Z')
const zeit = (min: number) => new Date(T0 + min * MIN).toISOString()
const antwort = (id: string, min: number, aus = 1_000_000) => ({
  type: 'assistant', timestamp: zeit(min),
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: aus } },
})
const frage = (text: string, min: number) => ({ type: 'user', timestamp: zeit(min), message: { role: 'user', content: text } })
const jsonl = (z: object[]) => z.map(x => JSON.stringify(x)).join('\n') + '\n'

test('Ein später angehängter zweiter Abdruck des Verlaufs zählt nicht noch einmal', () => {
  const l = new Leser()
  const verlauf = [frage('a', 0), antwort('m1', 1), frage('b', 2), antwort('m2', 3)]
  l.zeilen(jsonl([...verlauf, antwort('m3', 4)]))
  // Die App schreibt den Verlauf erneut ans Ende, dann geht es normal weiter.
  l.zeilen(jsonl([...verlauf, frage('c', 5), antwort('m4', 6)]))
  // 4 Antworten zu je 1 Mio. Ausgabe-Tokens (Opus 5.5: 20 $), nicht 6.
  expect(Math.abs(summe(l.bilanz().normal) - 80) < 1e-6).toBe(true)
  // Auch nach Speichern und Laden bleibt die Grenze erhalten.
  const w = Leser.aus(JSON.parse(JSON.stringify(l.stand())))
  w.zeilen(jsonl([antwort('m1', 1), antwort('m5', 7)]))
  expect(Math.abs(summe(w.bilanz().normal) - 100) < 1e-6).toBe(true)
})

test('Warmhalten zählt Nachrichten, nicht Antworten', () => {
  const l = new Leser()
  l.zeilen(jsonl([
    { ...frage('⟳ Warmhalten 1/8 (automatisch): Ich überlege noch.', 0) },
    antwort('w1', 1, 10), antwort('w2', 2, 10), // Werkzeugaufruf: zwei Antworten
  ]))
  expect(l.bilanz().pingAnzahl).toBe(1)
})

test('Eine Zeile über 1 MiB hält das Lesen nicht an', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [] } }) as never)
  on('session.info', () => ({ value: { transcriptPath: '/t/lang.jsonl' } }) as never)
  // Ein Bild in einer Zeile (1,5 MiB, mit Umlauten an der Schnittstelle), davor und danach je eine Antwort.
  const bild = 'ä'.repeat(800_000)
  const bytes = new TextEncoder().encode(jsonl([antwort('m1', 1), frage(bild, 2), antwort('m2', 3)]))
  on('fs.stat', () => ({ value: { kind: 'file', size: bytes.length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const o = (e as { options?: { offset?: number; length?: number; as?: string } }).options ?? {}
    const off = o.offset ?? 0
    const teil = bytes.slice(off, o.length ? off + o.length : undefined)
    return { value: o.as === 'bytes' ? { base64: teil.toBase64() } : new TextDecoder().decode(teil) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 40,00 \$/)
  await leiste.unmount()
})

test('/clear nimmt die alten Kosten immer mit, auch wenn danach mehr anfällt', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let usd = 0.2
  let pfad = '/t/a.jsonl'
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd } } }) as never)
  on('session.info', () => ({ value: { transcriptPath: pfad } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', () => ({ value: '' }) as never)
  on('fs.exists', () => ({ value: false }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  await $.session.end({ reason: 'clear', sessionId: 'a', resume: {} } as never)
  pfad = '/t/b.jsonl'
  usd = 0.6
  await $.session.measure({ context: { tokens: 1 }, rateLimits: [], cost: { usd }, changed: ['cost'] } as never)
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 0,80 \$/)
  await leiste.unmount()
})

test('Nach einem Chatwechsel feuert der Zeitplan des alten Chats nicht mehr', async ($, on) => {
  const uhr = welt(on, 1_000_000, 6)
  const gesendet: string[] = []
  on('prompt.submit', (_, e) => {
    gesendet.push(e.text)
    return { text: e.text } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await fenster.press({ key: 'halten-an' })
  await fenster.press({ key: 'halten-aus' }).catch(() => undefined)
  await fenster.press({ key: 'halten-an' }).catch(() => undefined)
  await $.session.end({ reason: 'resume', sessionId: 'a', resume: {} } as never)
  await uhr.advance(70_000)
  expect(gesendet.length).toBe(0)
  await fenster.unmount()
})

test('Ist der Speicher voll, räumt das Plugin vor dem Schreiben auf', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  const daten = new Map<string, unknown>()
  const index: Record<string, number> = {}
  for (let i = 0; i < 40; i++) { daten.set(`lesen:alt${i}`, { v: 2 }); index[`alt${i}`] = i }
  daten.set('lesen-index', index)
  on('store.get', (_, e) => ({ value: daten.get((e as { key: string }).key) }) as never)
  on('store.keys', () => ({ value: [...daten.keys()] }) as never)
  on('store.set', (_, e) => {
    const { key, value } = e as unknown as { key: string; value: unknown }
    // Mehr als 31 gemerkte Unterhaltungen passen nicht hinein.
    if (key.startsWith('lesen:') && !daten.has(key) && [...daten.keys()].filter(k => k.startsWith('lesen:')).length >= 31) {
      throw new Error('store full')
    }
    daten.set(key, value)
    return { value: { isSet: true, version: 1 } } as never
  })
  on('store.delete', (_, e) => { daten.delete((e as { key: string }).key); return { value: undefined } as never })
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd: 1 } } }) as never)
  on('session.info', () => ({ value: { transcriptPath: '/t/neu.jsonl' } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: PROTOKOLL.length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const gemerkt = [...daten.keys()].filter(k => k.startsWith('lesen:'))
  expect(gemerkt).toContain('lesen:neu')
  expect(gemerkt.length <= 30).toBe(true)
})

test('Nach /clear gilt die Restzeit des alten Chats nicht mehr, und es wird nichts warmgehalten', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let alt = true
  let pfad = '/t/a.jsonl'
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd: alt ? 1 : 0 },
      promptCache: alt ? { isWarm: true, ttl: '1h', expiresAt: jetzt + 6 * MIN, recacheTokens: 135000 } : undefined },
  }) as never)
  on('session.info', () => ({ value: { transcriptPath: pfad } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', () => ({ value: '' }) as never)
  on('fs.exists', () => ({ value: false }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  const gesendet: string[] = []
  on('prompt.submit', (_, e) => {
    gesendet.push(e.text)
    return { text: e.text } as never
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await fenster.press({ key: 'halten-an' })
  await $.session.end({ reason: 'clear', sessionId: 'a', resume: {} } as never)
  alt = false
  pfad = '/t/b.jsonl'
  await $.session.measure({ context: { tokens: 1 }, rateLimits: [], cost: { usd: 0 }, changed: ['cost'] } as never)
  await uhr.advance(3000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  const zeile = (await leiste.find({ type: 'Text', text: /^●/ }))?.text ?? ''
  expect(zeile).toMatch(/^●  Cache –/)
  expect(zeile).toMatch(/Sitzung 1,00 \$/)
  await uhr.advance(10 * MIN)
  expect(gesendet.length).toBe(0)
  await leiste.unmount()
  await fenster.unmount()
})

// ---- Abzweige, Herkunft, frischer Cache-Stand, /clear und /resume ----

test('Ein Seiten-Chat zählt die kopierten Antworten seines Ursprungs nicht', () => {
  const l = new Leser()
  l.eigeneId = 'neu'
  l.zeilen(jsonl([
    { ...frage('alt', 0), sessionId: 'ursprung' }, { ...antwort('u1', 1), sessionId: 'ursprung' },
    { ...frage('neu', 2), sessionId: 'neu' }, { ...antwort('n1', 3), sessionId: 'neu' },
  ]))
  expect(Math.abs(summe(l.bilanz().normal) - 20) < 1e-6).toBe(true)
  // Ohne eigene Kennung (Subagenten-Protokolle) zählt alles.
  const a = new Leser()
  a.zeilen(jsonl([{ ...antwort('s1', 1), sessionId: 'eltern' }]))
  expect(Math.abs(summe(a.bilanz().normal) - 20) < 1e-6).toBe(true)
})

test('Eine selbst getippte Nachricht mit dem Zeichen ist kein Warmhalten', () => {
  const l = new Leser()
  l.zeilen(jsonl([
    { ...frage('⟳ Warmhalten 2/8 kam zu früh', 0), origin: { kind: 'human' } },
    antwort('m1', 1),
  ]))
  expect(l.bilanz().pingAnzahl).toBe(0)
  expect(Math.abs(summe(l.bilanz().normal) - 20) < 1e-6).toBe(true)
})

test('Haiku 5.5: Neuaufbau über 100.000 Tokens zum fünffachen Preis', () => {
  const klein = neuaufbau(100_000, 'claude-haiku-5-5', '1h')
  const gross = neuaufbau(200_000, 'claude-haiku-5-5', '1h')
  expect(Math.abs(gross.neu / klein.neu - 10) < 1e-9).toBe(true)
})

test('Ist der Cache laut App inzwischen kalt, geht keine Warmhalte-Nachricht raus', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let warm = true
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd: 1 },
      promptCache: { isWarm: warm, ttl: '1h', expiresAt: jetzt + 6 * MIN, recacheTokens: warm ? 135000 : undefined } },
  }) as never)
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', () => ({ value: '' }) as never)
  on('fs.exists', () => ({ value: false }))
  const gesendet: string[] = []
  on('prompt.submit', (_, e) => {
    gesendet.push(e.text)
    return { text: e.text } as never
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await fenster.press({ key: 'halten-an' })
  // Eine Zusammenfassung schreibt den Cache um, ohne dass die App es meldet.
  warm = false
  await uhr.advance(2 * MIN)
  expect(gesendet.length).toBe(0)
  await fenster.unmount()
})

test('Ein /clear-Übertrag landet nicht in einem per /resume geöffneten anderen Chat', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let usd = 2
  let pfad: string | undefined = '/t/a.jsonl'
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: { usd } } }) as never)
  on('session.info', () => ({ value: { transcriptPath: pfad } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', () => ({ value: '' }) as never)
  on('fs.exists', () => ({ value: false }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  // /clear, die App kennt das neue Protokoll noch nicht ...
  await $.session.end({ reason: 'clear', sessionId: 'a', resume: {} } as never)
  pfad = undefined
  usd = 0
  await uhr.advance(3000)
  // ... und schon geht es per /resume in einen ganz anderen Chat.
  await $.session.end({ reason: 'resume', sessionId: 'x', resume: {} } as never)
  pfad = '/t/c.jsonl'
  usd = 0.5
  await $.session.measure({ context: { tokens: 1 }, rateLimits: [], cost: { usd }, changed: ['cost'] } as never)
  await uhr.advance(6000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 0,50 \$/)
  await leiste.unmount()
})

test('Nach /clear ohne bekanntes neues Protokoll zählt der alte Chat nicht doppelt', async ($, on) => {
  const jetzt = 1_000_000
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'cache' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let usd: number | undefined
  let pfad: string | undefined = '/t/a.jsonl'
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1 }, rateLimits: [], cost: usd === undefined ? undefined : { usd } } }) as never)
  on('session.info', () => ({ value: { transcriptPath: pfad } }) as never)
  // Der alte Chat: eine Antwort für 20 $ (1 Mio. Ausgabe-Tokens Opus 5.5).
  const alt = new TextEncoder().encode(jsonl([antwort('m1', 1)]))
  on('fs.stat', () => ({ value: { kind: 'file', size: pfad === '/t/a.jsonl' ? alt.length : 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: pfad === '/t/a.jsonl' ? new TextDecoder().decode(alt.slice(off)) : '' } as never
  })
  on('fs.exists', () => ({ value: false }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  await $.session.end({ reason: 'clear', sessionId: 'a', resume: {} } as never)
  pfad = undefined
  usd = 0
  await uhr.advance(6000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 20,00 \$/)
  await leiste.unmount()
})

test('Nach „Aus“ geht keine Warmhalte-Nachricht mehr raus', async ($, on) => {
  const uhr = welt(on, 1_000_000, 6)
  const gesendet: string[] = []
  on('prompt.submit', (_, e) => {
    gesendet.push(e.text)
    return { text: e.text } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const fenster = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await fenster.press({ key: 'halten-an' })
  await fenster.press({ key: 'halten-aus' })
  await uhr.advance(2 * MIN)
  expect(gesendet.length).toBe(0)
  await fenster.unmount()
})
