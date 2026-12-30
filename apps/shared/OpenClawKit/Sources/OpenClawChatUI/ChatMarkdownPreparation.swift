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
        let stripsTransport: Bool

        init(
            text: String,
            isComplete: Bool,
            defaultDisclosureSummary: String,
            stripsTransport: Bool = true)
        {
            self.text = text
            self.isComplete = isComplete
            self.defaultDisclosureSummary = defaultDisclosureSummary
            self.stripsTransport = stripsTransport
        }

        /// Swift String equality merges canonically equivalent spellings; copyable code keeps the bytes.
        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.isComplete == rhs.isComplete && lhs.stripsTransport == rhs.stripsTransport &&
                self.sameBytes(lhs.text, rhs.text) &&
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
        stripsTransport: Bool = true,
        completed: ChatCompletedMarkdownCache? = nil) -> ChatMarkdownRenderSnapshot
    {
        let input = Input(
            text: text,
            isComplete: isComplete,
            defaultDisclosureSummary: defaultDisclosureSummary,
            stripsTransport: stripsTransport)
        if let prepared, prepared.input == input { return prepared.snapshot }
        func make() -> ChatMarkdownRenderSnapshot {
            ChatMarkdownRenderSnapshot(
                text: text,
                isComplete: isComplete,
                stripsTransport: stripsTransport,
                defaultDisclosureSummary: defaultDisclosureSummary)
        }
        let snapshot = completed?.snapshot(for: input, create: make) ?? make()
        self.prepared = (input, snapshot)
        return snapshot
    }
}

/// Parsed content only: the renderer still applies typography, appearance, file labels and wrapping at draw time.
@MainActor
final class ChatCompletedMarkdownCache {
    private final class Entry {
        let input: ChatMarkdownPreparation.Input
        let snapshot: ChatMarkdownRenderSnapshot

        init(input: ChatMarkdownPreparation.Input, snapshot: ChatMarkdownRenderSnapshot) {
            self.input = input
            self.snapshot = snapshot
        }
    }

    private let entryLimit: Int
    private let sourceByteLimit: Int
    private var entries: [ChatMarkdownPreparation.Input: Entry] = [:]
    private var insertionOrder: [Entry] = []
    private var protectedOrder: [Entry] = []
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
            if let index = self.protectedOrder.lastIndex(where: { $0 === cached }) {
                if index == self.protectedOrder.count - 1 { return cached.snapshot }
                self.protectedOrder.remove(at: index)
            } else if let index = self.insertionOrder.lastIndex(where: { $0 === cached }) {
                self.insertionOrder.remove(at: index)
                self.protectedSourceBytes += cost
            }
            self.protectedOrder.append(cached)
            while self.protectedOrder.count > max(1, self.entryLimit / 4) ||
                self.protectedSourceBytes > self.sourceByteLimit / 4
            {
                let oldest = self.protectedOrder.removeFirst()
                self.protectedSourceBytes -= oldest.input.byteCount
                self.insertionOrder.append(oldest)
            }
            return cached.snapshot
        }
        let snapshot = create()
        // Source bytes do not bound decoded bitmaps. Keep inline image snapshots mounted-only.
        guard snapshot.images.isEmpty, !snapshot.placedImages else { return snapshot }
        var evicted = 0
        while self.entries.count >= self.entryLimit || self.sourceBytes + cost > self.sourceByteLimit {
            let oldest: Entry
            if evicted < self.insertionOrder.count {
                oldest = self.insertionOrder[evicted]
                evicted += 1
            } else {
                oldest = self.protectedOrder.removeFirst()
                self.protectedSourceBytes -= oldest.input.byteCount
            }
            self.entries.removeValue(forKey: oldest.input)
            self.sourceBytes -= oldest.input.byteCount
        }
        self.insertionOrder.removeFirst(evicted)
        let entry = Entry(input: input, snapshot: snapshot)
        self.insertionOrder.append(entry)
        self.entries[input] = entry
        self.sourceBytes += cost
        return snapshot
    }
}
