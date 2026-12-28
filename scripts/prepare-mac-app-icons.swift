import Foundation
import JavaScriptCore

struct ArtworkError: LocalizedError {
    let errorDescription: String?
}

let sourceRoot = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let work = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let graphite = ["solid": "srgb:0.16863,0.18039,0.18824,1.00000"]
let designs: [(name: String, source: String, darkFill: [String: Any], darkForeground: String?)] = [
    ("paper", "Icon.icon", ["linear-gradient": [
        "srgb:0.19200,0.19200,0.19200,1.00000", "srgb:0.07800,0.07800,0.07800,1.00000",
    ]], nil),
    ("heritage", "AppIconDesigns/Heritage.icon", ["solid": "srgb:0.13333,0.13333,0.13333,1.00000"], nil),
    ("clawmark", "AppIconDesigns/Clawmark.icon", ["solid": "srgb:0.10196,0.10980,0.12157,1.00000"], nil),
    ("origami", "AppIconDesigns/Origami.icon", ["solid": "srgb:0.07451,0.12549,0.20000,1.00000"], nil),
    ("pincer", "AppIconDesigns/Pincer.icon", graphite, "#f8f5ec"),
    ("openC", "AppIconDesigns/OpenC.icon", graphite, "#f8f5ec"),
]

var sourcePath = "apps/macos"
do {
    guard let context = JSContext(), let json = context.objectForKeyedSubscript("JSON") else {
        throw ArtworkError(errorDescription: "Cannot initialize the system JSON parser.")
    }
    for design in designs {
        for appearance in ["light", "dark"] {
            sourcePath = "apps/macos/\(design.source)"
            let directory = work.appendingPathComponent("\(design.name)-\(appearance)")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let icon = directory.appendingPathComponent("Icon.icon")
            try FileManager.default.copyItem(at: sourceRoot.appendingPathComponent(design.source), to: icon)
            guard appearance == "dark" else { continue }

            let descriptor = icon.appendingPathComponent("icon.json")
            sourcePath += "/icon.json"
            let text = try String(contentsOf: descriptor, encoding: .utf8)
            // Foundation accepts trailing commas in JSON; the artwork format requires strict JSON.
            let document = json.invokeMethod("parse", withArguments: [text])
            if let error = context.exception {
                throw ArtworkError(errorDescription: error.toString())
            }
            guard let document, document.isObject, !document.isArray, !document.isNull else {
                throw ArtworkError(errorDescription: "Expected a JSON object.")
            }
            document.setValue(design.darkFill, forProperty: "fill")
            guard let updated = json.invokeMethod("stringify", withArguments: [document])?.toString() else {
                throw ArtworkError(errorDescription: "Cannot serialize the icon descriptor.")
            }
            try updated.write(to: descriptor, atomically: false, encoding: .utf8)

            if let foreground = design.darkForeground {
                sourcePath = "apps/macos/\(design.source)/Assets/molty.svg"
                let artwork = icon.appendingPathComponent("Assets/molty.svg")
                let svg = try XMLDocument(contentsOf: artwork, options: .nodePreserveAll)
                guard let root = svg.rootElement() else {
                    throw ArtworkError(errorDescription: "Expected an SVG root element.")
                }
                let fill = XMLNode(kind: .attribute)
                fill.name = "fill"
                fill.stringValue = foreground
                root.removeAttribute(forName: "fill")
                root.addAttribute(fill)
                try svg.xmlData.write(to: artwork)
            }
        }
    }
} catch {
    FileHandle.standardError.write(Data("\(sourcePath): \(error.localizedDescription)\n".utf8))
    exit(1)
}
