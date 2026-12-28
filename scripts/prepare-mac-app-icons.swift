import Foundation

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

do {
    for design in designs {
        for appearance in ["light", "dark"] {
            let directory = work.appendingPathComponent("\(design.name)-\(appearance)")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let icon = directory.appendingPathComponent("Icon.icon")
            try FileManager.default.copyItem(at: sourceRoot.appendingPathComponent(design.source), to: icon)
            guard appearance == "dark" else { continue }

            let descriptor = icon.appendingPathComponent("icon.json")
            let data = try Data(contentsOf: descriptor)
            guard var document = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw CocoaError(.fileReadCorruptFile, userInfo: [NSURLErrorKey: descriptor])
            }
            document["fill"] = design.darkFill
            try JSONSerialization.data(withJSONObject: document).write(to: descriptor)

            // Monochrome pairs invert the glyph as well as the tile.
            if let foreground = design.darkForeground {
                let artwork = icon.appendingPathComponent("Assets/molty.svg")
                let svg = try XMLDocument(contentsOf: artwork, options: .nodePreserveAll)
                guard let root = svg.rootElement() else {
                    throw CocoaError(.fileReadCorruptFile, userInfo: [NSURLErrorKey: artwork])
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
    FileHandle.standardError.write(Data("Unable to prepare app icons: \(error.localizedDescription)\n".utf8))
    exit(1)
}
