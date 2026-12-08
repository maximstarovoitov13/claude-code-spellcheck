# spellcheck — a Claude Code mod

Underlines misspelled words in the Claude Code prompt box as you type, in red, using the macOS
spell checker (NSSpellChecker, so it shares your Mac's dictionaries and learned words). A dim
`→ guess · guess` after the word behind the caret shows the top suggestions.

> **macOS only.** The checker is a small Swift helper built on the Mac's own spell checker.
> It needs the Xcode Command Line Tools (`xcode-select --install`) for `swiftc`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install spellcheck --marketplace maximstarovoitov13/claude-code-spellcheck
```

Answer `y` to add the marketplace, then pick a scope (user scope = every session).

From a shell:

```
claude plugin install spellcheck --marketplace maximstarovoitov13/claude-code-spellcheck
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then
**Plugins**, **Add marketplace** with `maximstarovoitov13/claude-code-spellcheck`, then **Add plugin**.

The first session after install compiles the helper (a few seconds; the status line says
"spellcheck: building helper…").

## What it does

- British and American spellings both pass; Cyrillic words are checked in Russian, Arabic in Arabic.
- Skips code (backticks, fences), paths, URLs, flags, @mentions, /commands, `[Image #N]`, camelCase, acronyms.
- The word still being typed is left alone until a space or punctuation follows it.
- To fix a word: Backspace (or ←) to put the caret back at the end of the underlined word; its
  guesses join the typeahead, Tab takes one. They never show while you type, so Enter still sends.

## Commands

| Command | Does |
| --- | --- |
| `/spell` | Status |
| `/spell on` / `/spell off` | Turn it on or off for this session |
| `/spell add <word>` | Add a word to your Mac's dictionary (shared with other Mac apps) |
| `/spell forget <word>` | Remove a word from your Mac's dictionary |

## How it works

`hooks/register.ts` is the hooks module: it paints underlines from a cache on every keystroke and
sends unseen words to the helper after a 300 ms pause. `helper/spellcheck.swift` is compiled to
`helper/spellcheckd` (gitignored) on first use, and again whenever the source is newer than the
binary; it answers JSON lines over stdin/stdout.

## License

MIT
