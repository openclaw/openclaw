import Foundation

struct ChatJSONRow: Identifiable {
    let id: Int
    let key: String
    let value: String
    let children: [Self]?

    var literal: String {
        self.children == nil ? self.value : self.value == "[" ? "[]" : "{}"
    }

    static func rows(for source: String) -> [Self]? {
        guard source.utf8.count <= 20000 else { return nil }
        let number = #/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/#
        let lexeme = #/
            "(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"
            | -?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?
            | true | false | null | [^\x20\t\n\r]
        /#
        let tokens = source.matches(of: lexeme).map(\.output)
        guard tokens.count <= 4000 else { return nil }
        var cursor = tokens.startIndex
        func take() -> Substring? {
            guard cursor < tokens.endIndex else { return nil }
            defer { cursor += 1 }
            return tokens[cursor]
        }
        func parse(key: String, depth: Int) -> Self? {
            let id = cursor
            guard let token = take() else { return nil }
            if token != "{" && token != "[" {
                guard (token.first == "\"" && token.count >= 2) || token == "true" || token == "false" || token ==
                    "null" ||
                    token.wholeMatch(of: number) != nil else { return nil }
                return Self(id: id, key: key, value: String(token), children: nil)
            }
            // The Control UI's limit: at most 64 open objects or arrays (markdown-json.ts).
            guard depth < 64 else { return nil }
            let object = token == "{"
            let end: Substring = object ? "}" : "]"
            var children: [Self] = []
            if cursor < tokens.count, tokens[cursor] == end {
                cursor += 1
            } else {
                while true {
                    let label: String
                    if object {
                        guard let name = take(), name.first == "\"", take() == ":",
                              let decoded = try? JSONDecoder().decode(String.self, from: Data(name.utf8))
                        else { return nil }
                        label = decoded
                    } else {
                        label = String(children.count)
                    }
                    guard let child = parse(key: label, depth: depth + 1) else { return nil }
                    children.append(child)
                    let separator = take()
                    if separator == end { break }
                    guard separator == "," else { return nil }
                }
            }
            return Self(id: id, key: key, value: String(token), children: children)
        }
        guard let root = parse(key: "", depth: 0), cursor == tokens.endIndex else { return nil }
        return root.children
    }
}
