import Foundation
import Testing
@testable import OpenClawChatUI

/// From this directory: swift test -c release -Xswiftc -enable-testing
/// Acceptance: eight serial AB/BA pairs of five alternating passes over 200 distinct messages.
/// Require >25% less total time in at least seven pairs, and median first-pass time at most 1.20x base.
/// This measures completed snapshot preparation and the existing code highlighting path, not SwiftUI layout or FPS.
@MainActor
struct ChatMarkdownRemountBenchmark {
    private struct Sample {
        let passes: [Double]
        var cold: Double {
            self.passes[0]
        }

        var revisits: Double {
            self.passes.dropFirst().reduce(0, +)
        }

        var total: Double {
            self.cold + self.revisits
        }
    }

    private static func message(_ index: Int) -> String {
        let notes = [
            "Compare the **measured** response with the previous observation.",
            "Compare a **medição** da resposta com a observação anterior.",
            "前回の観測値と今回の**測定結果**を比較してください。",
            "قارن **القياس** الحالي بالملاحظة السابقة.",
        ]
        return #"""
        ## Report / Relatório / 結果 \#(index)

        \#(notes[index % notes.count]) The reference value is \(x^2 + y^2\); see [observation \#(index)](https://example.org/observations/\#(index)).

        - Collect the reading for station **\#(index)**.
        - Record the change under run \#(index).

        ```swift
        func observation\#(index)(_ samples: [Int]) -> Int {
            // Keep the original calibration.
            let offset = \#(index)
            return samples.reduce(offset, +)
        }
        ```
        """#
    }

    private static func run(_ messages: [String], prepare: (String) -> ChatMarkdownRenderSnapshot) -> Sample {
        // Give both arms the same initial global highlight state. These unrelated blocks displace the
        // measured corpus from the production cache (160 slots); no tokenization bypass or custom memo.
        for index in messages.indices {
            _ = ChatCodeHighlightCache.highlighted(code: "let seed = \(index)", languageId: "swift")
        }
        var childMounts = 0
        var highlights = 0
        var highlightedRuns = 0
        var passes: [Double] = []
        for pass in 0..<5 {
            let start = DispatchTime.now().uptimeNanoseconds
            for offset in messages.indices {
                let index = pass.isMultiple(of: 2) ? offset : messages.count - 1 - offset
                let snapshot = prepare(messages[index])
                for block in snapshot.blocks {
                    switch block {
                    case let .list(list):
                        for item in list.items {
                            for case let .markdown(source) in item.content {
                                // Completed list children are separate text-input renderers.
                                childMounts += prepare(source).blocks.count
                            }
                        }
                    case let .code(code):
                        let attributed = ChatCodeHighlightCache.highlighted(code: code.code, languageId: code.language)
                        highlightedRuns += attributed.runs.count
                        highlights += 1
                    default: break
                    }
                }
            }
            passes.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        }
        let remounts = messages.count * passes.count
        #expect(childMounts == 2 * remounts)
        #expect(highlights == remounts)
        #expect(highlightedRuns > highlights)
        print(
            "remounts=\(remounts) childBlocks=\(childMounts)",
            "highlightCalls=\(highlights) highlightedRuns=\(highlightedRuns)")
        return Sample(passes: passes)
    }

    private static func ms(_ value: Double) -> String {
        String(format: "%.3f", value)
    }

    private static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        return (sorted[(sorted.count - 1) / 2] + sorted[sorted.count / 2]) / 2
    }

    private static func summarize(_ label: String, _ samples: [Sample]) {
        for (phase, times) in [
            ("cold", samples.map(\.cold)),
            ("revisits", samples.map(\.revisits)),
            ("total", samples.map(\.total)),
        ] {
            let values = times.sorted()
            let p95 = values[Int(ceil(0.95 * Double(values.count))) - 1]
            print(
                "\(label) \(phase) ms median=\(self.ms(self.median(values))) p95=\(self.ms(p95))",
                "range=\(self.ms(values[0]))...\(self.ms(values[values.count - 1]))")
        }
    }

    @Test
    func `completed rows`() {
        #if DEBUG
        Issue.record("Run the remount benchmark in Release (-c release)")
        return
        #else
        let messages = (0..<200).map(Self.message)
        // Warm the parser and common math formula, not a measured row or a completed cache entry.
        let warmup = ChatMarkdownPreparation().snapshot(
            text: Self.message(messages.count), isComplete: true, defaultDisclosureSummary: "Details")
        #expect(warmup.blocks.contains {
            if case .heading = $0 {
                true
            } else {
                false
            }
        })
        #expect(warmup.blocks.contains {
            if case let .prose(p) = $0 {
                p.inlineContent != nil
            } else { false }
        })
        var baseline: [Sample] = []
        var candidate: [Sample] = []
        for pair in 0..<8 {
            for usesCache in pair.isMultiple(of: 2) ? [false, true] : [true, false] {
                let completed = usesCache ? ChatCompletedMarkdownCache() : nil
                let sample = Self.run(messages) { text in
                    ChatMarkdownPreparation().snapshot(
                        text: text,
                        isComplete: true,
                        defaultDisclosureSummary: "Details",
                        completed: completed)
                }
                let label = usesCache ? "candidate" : "base"
                print("pair=\(pair + 1) \(label) passes_ms=\(sample.passes.map(Self.ms))")
                if usesCache { candidate.append(sample) } else { baseline.append(sample) }
            }
        }
        Self.summarize("base", baseline)
        Self.summarize("candidate", candidate)
        let gains = zip(baseline, candidate).map { 1 - $1.total / $0.total }
        let coldRatio = Self.median(candidate.map(\.cold)) / Self.median(baseline.map(\.cold))
        print("paired gains_pct=\(gains.map { Self.ms(100 * $0) }); cold median ratio=\(Self.ms(coldRatio))")
        #expect(gains.count(where: { $0 > 0.25 }) >= 7)
        #expect(coldRatio <= 1.20)
        #endif
    }
}
