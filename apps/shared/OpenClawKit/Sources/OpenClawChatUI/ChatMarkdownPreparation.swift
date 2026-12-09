import SwiftUI

extension EnvironmentValues {
    @Entry var openClawCompletedMarkdownCache: ChatCompletedMarkdownCache?
}

/// A mounted row keeps its current result, including live text. The transcript may also retain
/// completed text across row lifetimes; neither owner publishes changes while evaluating a view.
@MainActor
final class ChatMarkdownPreparation {
    struct Input: Hashable {
        let text: String
        let isComplete: Bool
        let defaultDisclosureSummary: String

        /// Swift String equality merges canonically equivalent spellings; copyable code keeps the bytes.
        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.isComplete == rhs.isComplete && self.sameBytes(lhs.text, rhs.text) &&
                self.sameBytes(lhs.defaultDisclosureSummary, rhs.defaultDisclosureSummary)
        }

        private static func sameBytes(_ left: String, _ right: String) -> Bool {
            var left = left
            var right = right
            return left.withUTF8 { lhs in
                right.withUTF8 { rhs in
                    lhs.count == rhs.count && (lhs.baseAddress == rhs.baseAddress || lhs.elementsEqual(rhs))
                }
            }
        }

        var byteCount: Int {
            self.text.utf8.count + self.defaultDisclosureSummary.utf8.count
        }
    }

    private var prepared: (input: Input, snapshot: ChatMarkdownRenderSnapshot)?

    func snapshot(
        text: String,
        isComplete: Bool,
        defaultDisclosureSummary: String,
        completed: ChatCompletedMarkdownCache? = nil) -> ChatMarkdownRenderSnapshot
    {
        let input = Input(text: text, isComplete: isComplete, defaultDisclosureSummary: defaultDisclosureSummary)
        if let prepared, prepared.input == input { return prepared.snapshot }
        func make() -> ChatMarkdownRenderSnapshot {
            ChatMarkdownRenderSnapshot(
                text: text, isComplete: isComplete, defaultDisclosureSummary: defaultDisclosureSummary)
        }
        let snapshot = completed?.snapshot(for: input, create: make) ?? make()
        self.prepared = (input, snapshot)
        return snapshot
    }
}

/// Parsed content only: the renderer still applies typography, appearance, file labels and wrapping at draw time.
@MainActor
final class ChatCompletedMarkdownCache {
    private let entryLimit: Int
    private let sourceByteLimit: Int
    private var entries: [ChatMarkdownPreparation.Input: ChatMarkdownRenderSnapshot] = [:]
    private var insertionOrder: [ChatMarkdownPreparation.Input] = []
    private var protectedOrder: [ChatMarkdownPreparation.Input] = []
    private var protectedSourceBytes = 0
    private var sourceBytes = 0

    init(entryLimit: Int = 512, sourceByteLimit: Int = 512 * 1024) {
        self.entryLimit = entryLimit
        self.sourceByteLimit = sourceByteLimit
    }

    func snapshot(
        for input: ChatMarkdownPreparation.Input,
        create: () -> ChatMarkdownRenderSnapshot) -> ChatMarkdownRenderSnapshot
    {
        let cost = input.byteCount
        guard input.isComplete, self.entryLimit > 0, cost <= self.sourceByteLimit else { return create() }
        if let cached = self.entries[input] {
            if let index = self.protectedOrder.firstIndex(of: input) {
                self.protectedOrder.remove(at: index)
            } else {
                self.insertionOrder.removeAll { $0 == input }
                self.protectedSourceBytes += cost
            }
            self.protectedOrder.append(input)
            while self.protectedOrder.count > max(1, self.entryLimit / 4) ||
                self.protectedSourceBytes > self.sourceByteLimit / 4
            {
                let oldest = self.protectedOrder.removeFirst()
                self.protectedSourceBytes -= oldest.byteCount
                self.insertionOrder.append(oldest)
            }
            return cached
        }
        let snapshot = create()
        // Source bytes do not bound decoded bitmaps. Keep inline image snapshots mounted-only.
        guard snapshot.images.isEmpty else { return snapshot }
        var evicted = 0
        while self.entries.count >= self.entryLimit || self.sourceBytes + cost > self.sourceByteLimit {
            let oldest: ChatMarkdownPreparation.Input
            if evicted < self.insertionOrder.count {
                oldest = self.insertionOrder[evicted]
                evicted += 1
            } else {
                oldest = self.protectedOrder.removeFirst()
                self.protectedSourceBytes -= oldest.byteCount
            }
            self.entries.removeValue(forKey: oldest)
            self.sourceBytes -= oldest.byteCount
        }
        self.insertionOrder.removeFirst(evicted)
        self.insertionOrder.append(input)
        self.entries[input] = snapshot
        self.sourceBytes += cost
        return snapshot
    }
}
