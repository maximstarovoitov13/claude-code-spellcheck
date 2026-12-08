// spellcheckd: a long-lived macOS spell checker for the spellcheck mod.
// Reads one JSON request per line on stdin, answers one JSON line on stdout:
//   {"id":1,"op":"check","words":["teh","running"]} -> {"id":1,"bad":{"teh":["the","ten","tea"]}}
//   {"id":2,"op":"learn","word":"tmux"}            -> {"id":2,"ok":true}
//   {"id":3,"op":"forget","word":"tmux"}           -> {"id":3,"ok":true}
// Uses NSSpellChecker, so it shares the Mac's dictionaries and learned words.
import AppKit

let sc = NSSpellChecker.shared
let english = sc.userPreferredLanguages.first { $0.hasPrefix("en") } ?? "en"

// The English checker accepts any Cyrillic word, so route each word by script.
func language(for word: String) -> String? {
    for u in word.unicodeScalars {
        switch u.value {
        case 0x0400...0x04FF: return "ru"
        case 0x0600...0x06FF: return "ar"
        case 0x41...0x5A, 0x61...0x7A, 0xC0...0x24F: return english
        default: continue
        }
    }
    return nil
}

// nil when the word is spelled right, else up to three guesses.
func isSpelledRight(_ word: String, _ lang: String) -> Bool {
    sc.checkSpelling(of: word, startingAt: 0, language: lang, wrap: false,
                     inSpellDocumentWithTag: 0, wordCount: nil).location == NSNotFound
}

func check(_ word: String) -> [String]? {
    guard let lang = language(for: word) else { return nil }
    if isSpelledRight(word, lang) { return nil }
    // British and American spellings are both fine in a prompt.
    if lang == english, english != "en", isSpelledRight(word, "en") { return nil }
    let range = NSRange(location: 0, length: (word as NSString).length)
    let guesses = sc.guesses(forWordRange: range, in: word, language: lang,
                             inSpellDocumentWithTag: 0) ?? []
    return Array(guesses.prefix(3))
}

setvbuf(stdout, nil, _IOLBF, 0)

while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { continue }
    var out: [String: Any] = ["id": msg["id"] ?? 0]
    switch msg["op"] as? String {
    case "check":
        var bad: [String: [String]] = [:]
        for w in (msg["words"] as? [String]) ?? [] {
            if let g = check(w) { bad[w] = g }
        }
        out["bad"] = bad
    case "learn":
        if let w = msg["word"] as? String { sc.learnWord(w) }
        out["ok"] = true
    case "forget":
        if let w = msg["word"] as? String { sc.unlearnWord(w) }
        out["ok"] = true
    default:
        out["error"] = "unknown op"
    }
    if let d = try? JSONSerialization.data(withJSONObject: out),
       let s = String(data: d, encoding: .utf8) {
        print(s)
    }
}
