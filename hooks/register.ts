import type { EngineInterface, PromptDecoration, Register } from 'claude-code'

// Underlines misspelled words in the prompt box as you type.
//
// Words are checked by helper/spellcheckd (macOS NSSpellChecker), a child held
// open for the session. Every keystroke paints from the cache at once, so the
// underlines never flicker; words the cache has not seen go to the helper
// after a short pause in typing, and the result is painted when it lands.

type Ctx = EngineInterface
type Token = { start: number; end: number; word: string }
type Reply = { id: number; bad?: Record<string, string[]>; ok?: boolean; error?: string }
type ChildToken = Awaited<ReturnType<Ctx['process']['open']>>['token']

const PAUSE_MS = 300
const MAX_CACHE = 5000

// Regions that are not prose: code, URLs, pasted-content placeholders.
const SKIP_REGIONS = [
  /```[\s\S]*?(?:```|$)/g, // fenced code, closed or still open
  /`[^`\n]*(?:`|$)/gm, // inline code, closed or still open
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, // URLs
  /\[(?:Image|Pasted text) #\d+[^\]]*\]/g, // [Image #1], [Pasted text #2 +40 lines]
]
// A whitespace-separated chunk with any of these is a path, flag, mention,
// identifier, number or markup, not a word.
const SKIP_CHUNK = /[/\\@#_=<>{}[\]|~$%^*+0-9]|^[-.]|\w\.\w|::/
const WORD = /\p{L}[\p{L}\p{M}'’]*/gu

function tokens(text: string): Token[] {
  let masked = text
  for (const re of SKIP_REGIONS) masked = masked.replace(re, m => ' '.repeat(m.length))
  const out: Token[] = []
  for (const chunk of masked.matchAll(/\S+/g)) {
    if (SKIP_CHUNK.test(chunk[0])) continue
    for (const w of chunk[0].matchAll(WORD)) {
      const word = w[0].replace(/['’]+$/, '')
      if (word.length < 2) continue
      if (/\p{Lu}/u.test(word.slice(1))) continue // camelCase, ALLCAPS, acronyms
      const start = chunk.index! + w.index!
      out.push({ start, end: start + word.length, word })
    }
  }
  return out
}

// Module state; a reload starts it over (and ends the old helper).
// word -> null when spelled right, else the helper's guesses
const cache = new Map<string, string[] | null>()
let isOn = true
let helper: Promise<ChildToken | null> | undefined
let queue: Promise<unknown> = Promise.resolve()
let buffer = ''
let nextId = 1
let timer: { cancel: () => void } | undefined
let lastError = ''
let typedLetter = false // the last edit typed a letter: the word is still being written

function remember(word: string, guesses: string[] | null) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!)
  cache.set(word, guesses)
}

// The runs for a draft: misspelled words underlined, and the guesses shown
// dim after the misspelled word right behind the caret. The word the caret
// is in or at the end of is still being typed, so it is left alone.
function paintFor(text: string, cursor: number, withHint = true): PromptDecoration[] {
  const runs: PromptDecoration[] = []
  let hint: { at: number; guesses: string[] } | undefined
  for (const t of tokens(text)) {
    if (cursor > t.start && cursor <= t.end) continue
    const guesses = cache.get(t.word)
    if (!guesses) continue
    runs.push({ start: t.start, end: t.end, underline: true, color: 'error' })
    const between = t.end <= cursor ? text.slice(t.end, cursor) : '\n'
    if (guesses.length && /^[ \t.,;:!?)"'’]*$/.test(between)) hint = { at: t.end, guesses }
  }
  if (hint && withHint) {
    const virtualText = ` → ${hint.guesses.join(' · ')}`
    runs.push({ start: hint.at, end: hint.at, virtualText, dimColor: true })
  }
  return runs
}

async function startHelper($: Ctx): Promise<ChildToken | null> {
  try {
    const { CLAUDE_PLUGIN_ROOT: root } = await $.process.hookEnv()
    const src = `${root}/helper/spellcheck.swift`
    const bin = `${root}/helper/spellcheckd`
    const srcStat = await $.fs.stat(src)
    const binStat = await $.fs.stat(bin).catch(() => undefined)
    if (!binStat || binStat.mtimeMs < srcStat.mtimeMs) {
      $.ui.status('spellcheck: building helper…')
      const built = await $.process.run(['swiftc', '-O', src, '-o', bin], { timeoutMs: 180_000 })
      $.ui.status(undefined)
      if (built.exitCode !== 0) throw new Error(`swiftc failed: ${built.stderr.slice(0, 300)}`)
    }
    buffer = ''
    const { token } = await $.process.open({ argv: [bin] })
    return token
  } catch (err) {
    lastError = String(err)
    $.ui.log(`spellcheck: ${lastError}`, { to: 'debug' })
    return null
  }
}

// One request at a time, in order; null when the helper cannot answer.
function ask($: Ctx, msg: Record<string, unknown>): Promise<Reply | null> {
  const run = queue.then(async (): Promise<Reply | null> => {
    helper ??= startHelper($)
    const token = await helper
    if (!token) {
      helper = undefined // try again on the next request
      return null
    }
    const id = nextId++
    try {
      await $.process.send({ token, text: `${JSON.stringify({ ...msg, id })}\n` })
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          const reply = JSON.parse(line) as Reply
          if (reply.id === id) return reply
          continue
        }
        const piece = await $.process.read({ token })
        if ('exit' in piece) throw new Error('helper exited')
        if ('text' in piece && piece.stream === 'stdout') buffer += piece.text
      }
    } catch (err) {
      lastError = String(err)
      helper = undefined // start a fresh one next time
      return null
    }
  })
  queue = run.catch(() => null)
  return run
}

// After a pause in typing: check the words the cache has not seen, then
// paint the box if it still holds the draft that was checked.
async function checkBox($: Ctx) {
  if (!isOn) return
  const box = await $.prompt.read()
  const unseen = [...new Set(tokens(box.text).map(t => t.word))].filter(w => !cache.has(w))
  if (!unseen.length) return // the last edit's answer already painted all there is
  const reply = await ask($, { op: 'check', words: unseen })
  if (!reply?.bad) return
  for (const w of unseen) remember(w, reply.bad[w] ?? null)
  if (!unseen.some(w => reply.bad?.[w])) return // nothing new to underline
  const now = await $.prompt.read()
  if (now.text !== box.text) return // typed on meanwhile; that edit repaints
  // No hint here: the edit's own answer stays drawn beside this paint, and a
  // second hint would show twice. The next keystroke brings it.
  await $.prompt.paint({ text: now.text, decorations: paintFor(now.text, now.cursor, false) })
}

function schedule($: Ctx) {
  timer?.cancel()
  timer = $.clock.after(PAUSE_MS, () => void checkBox($).catch(() => {}))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'spell',
      description: 'Spellcheck: /spell on|off, /spell add <word>, /spell forget <word>',
    })
    void ask($, { op: 'check', words: ['warmup'] }) // build and start the helper early
    return next(e)
  })

  // Typing and pasting: paint from the cache now, check new words after a pause.
  on('prompt.edit', async ($, e, next) => {
    typedLetter = /\p{L}$/u.test(e.inputText)
    const r = await next(e)
    if (!isOn || !r.text) return r
    schedule($)
    const runs = paintFor(r.text, r.cursor)
    return runs.length ? { ...r, decorations: [...(r.decorations ?? []), ...runs] } : r
  })

  // Fixing a word: with the caret back at the end of an underlined word
  // (Backspace over the space, or an arrow key), its guesses join the
  // typeahead and Tab takes one. Never while the word is being typed, so
  // Enter still sends the prompt.
  on('prompt.autocomplete', async ($, e, next) => {
    const r = await next(e)
    if (!isOn || typedLetter) return r
    const t = tokens(e.text).find(x => x.end === e.cursor && x.start >= e.start)
    const guesses = t && cache.get(t.word)
    if (!t || !guesses?.length) return r
    const lead = e.text.slice(e.start, t.start) // "(" in "(teh"
    const rows = guesses.map(g => ({ text: lead + g, label: g, description: `spelling of "${t.word}"` }))
    return { suggestions: [...r.suggestions, ...rows] }
  })

  // History recall, a clear, another plugin's fill.
  on('prompt.change', async ($, e, next) => {
    const r = await next(e)
    if (isOn && e.text) schedule($)
    return r
  })

  on('prompt.submit', async ($, e, next) => {
    timer?.cancel()
    return next(e)
  })

  on('command.run', { command: 'spell' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const word = rest.join(' ')
    switch (verb.toLowerCase()) {
      case 'on':
        isOn = true
        return { text: 'Spellcheck is on.' }
      case 'off':
        isOn = false
        timer?.cancel()
        await $.prompt.paint({ decorations: [] })
        return { text: 'Spellcheck is off for this session. /spell on brings it back.' }
      case 'add':
      case 'forget': {
        if (!word) return { text: `Usage: /spell ${verb} <word>` }
        const reply = await ask($, { op: verb === 'add' ? 'learn' : 'forget', word })
        if (!reply?.ok) return { text: `Could not reach the spell checker. ${lastError}` }
        cache.delete(word)
        return {
          text:
            verb === 'add'
              ? `Added "${word}" to your Mac's dictionary (shared with other Mac apps).`
              : `Removed "${word}" from your Mac's dictionary.`,
        }
      }
      default: {
        const reply = await ask($, { op: 'check', words: ['teh'] })
        const state = reply?.bad ? 'running' : `not running${lastError ? ` (${lastError})` : ''}`
        return {
          text: [
            `Spellcheck is ${isOn ? 'on' : 'off'}; the macOS checker is ${state}.`,
            'Commands: /spell on · /spell off · /spell add <word> · /spell forget <word>',
          ].join('\n'),
        }
      }
    }
  })
}
