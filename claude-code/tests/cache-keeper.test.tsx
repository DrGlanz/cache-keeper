import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { Leser, kosten, neuaufbau, summe } from '../hooks/preise'

const MIN = 60_000

// Ein kleines Sitzungsprotokoll: eine normale Antwort (zweimal gestreamt,
// zaehlt einmal) und eine Antwort auf eine Warmhalte-Nachricht.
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

test('Protokoll: gleiche Antwort zaehlt einmal, Warmhalten getrennt', () => {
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

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...LEISTE, surface } as never)
    const zeile = (await ui.find({ type: 'Text', text: /^●/ }))?.text ?? ''
    expect(zeile).toMatch(/^●  Cache 4[67]:\d\d  ·  Sitzung 0,8\d \$  ·  Auffrischen ≈ 0,03 \$  ·  Neuaufbau ≈ 1,08 \$$/)
    expect(await ui.find({ type: 'Button', key: 'details' })).toBeDefined()
    await ui.unmount()
  }
})

test('Warmhalten schickt kurz vor Ablauf eine Nachricht und zaehlt mit', async ($, on) => {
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

test('Seitenfenster zeichnet sich auf jeder Oberflaeche', async ($, on) => {
  const uhr = welt(on, 1_000_000)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(3000)
  for (const surface of ['terminal', 'desktop'] as const) {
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

test('Haiku 5.5 ueber 100.000 Tokens kostet das Fuenffache', () => {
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

test('Summe folgt Claude Codes eigener Zaehlung; der Rest steht als eigene Zeile', async ($, on) => {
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
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/^●  Cache/)
  await leiste.unmount()
})

test('Nach einem Neustart liest das Plugin nur Neues, nicht das ganze Protokoll', async ($, on) => {
  const jetzt = 1_000_000
  const vorher = new Leser()
  vorher.zeilen(PROTOKOLL)
  vorher.offset = new TextEncoder().encode(PROTOKOLL).length
  const uhr = mock.clock(on, { now: jetzt })
  mock.store(on, { 'lesen:s': { at: 0, haupt: vorher.stand(), agenten: {} } })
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
  on('session.info', () => ({ value: { transcriptPath: bereit ? '/t/s.jsonl' : undefined } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(PROTOKOLL).length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    const off = (e as { options?: { offset?: number } }).options?.offset ?? 0
    return { value: new TextDecoder().decode(new TextEncoder().encode(PROTOKOLL).slice(off)) } as never
  })
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await uhr.advance(1000)
  const leiste = await $.ui.mount({ ...LEISTE, surface: 'desktop' } as never)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).not.toMatch(/Sitzung/)
  bereit = true
  await uhr.advance(6000)
  expect((await leiste.find({ type: 'Text', text: /^●/ }))?.text).toMatch(/Sitzung 3,00 \$/)
  await leiste.unmount()
})

test('Sehr lange Pfade (ueber 256 Zeichen) gehen nicht in Speicherschluessel ein', async ($, on) => {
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
  const lang = 'C:/Users/x/AppData/Local/' + 'sehr-langer-ordnername/'.repeat(12) + '60fdb040-3ab1-4686-9c35-6baaef18b971.jsonl'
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
  expect(schluessel).toContain('lesen:60fdb040-3ab1-4686-9c35-6baaef18b971')
  await leiste.unmount()
})
