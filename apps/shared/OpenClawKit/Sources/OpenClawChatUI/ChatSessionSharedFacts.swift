import Foundation

enum ChatSessionSharedFacts {
    static func decodeRows(from decoder: Decoder) throws -> [OpenClawChatSessionEntry] {
        let page = try decoder.container(keyedBy: Key.self)
        let facts = try page.decodeIfPresent([Fact].self, forKey: Key("sharedFacts")) ?? []
        guard !facts.isEmpty else {
            return try page.decode([OpenClawChatSessionEntry].self, forKey: Key("sessions"))
        }
        var rows = try page.nestedUnkeyedContainer(forKey: Key("sessions"))
        var entries: [OpenClawChatSessionEntry] = []
        while !rows.isAtEnd {
            let rowDecoder = try rows.superDecoder()
            let row = try rowDecoder.container(keyedBy: Key.self)
            let references = try row.decodeIfPresent([Int].self, forKey: Key("sharedFacts")) ?? []
            guard !references.isEmpty else {
                try entries.append(OpenClawChatSessionEntry(from: rowDecoder))
                continue
            }
            var sources: [String: KeyedDecodingContainer<Key>] = [:]
            for index in references {
                guard facts.indices.contains(index) else {
                    throw DecodingError.dataCorruptedError(
                        forKey: Key("sharedFacts"), in: row, debugDescription: "Invalid session fact reference")
                }
                let fact = facts[index]
                for key in fact.residualKeys {
                    sources[key.stringValue] = fact.container
                }
            }
            var entry: OpenClawChatSessionEntry
            if sources.isEmpty {
                entry = try OpenClawChatSessionEntry(from: rowDecoder)
            } else {
                for key in row.allKeys {
                    sources[key.stringValue] = row
                }
                entry = try OpenClawChatSessionEntry(from: RowDecoder(base: rowDecoder, sources: sources))
            }
            for index in references {
                for (key, apply) in facts[index].mutations where !row.contains(Key(key)) {
                    apply(&entry)
                }
            }
            entries.append(entry)
        }
        return entries
    }

    private struct Key: CodingKey {
        let stringValue: String
        var intValue: Int? {
            nil
        }

        init(_ value: String) {
            self.stringValue = value
        }

        init(stringValue: String) {
            self.stringValue = stringValue
        }

        init?(intValue _: Int) {
            nil
        }
    }

    private struct Fact: Decodable {
        let container: KeyedDecodingContainer<Key>
        let mutations: [String: (inout OpenClawChatSessionEntry) -> Void]
        let residualKeys: [Key]

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: Key.self)
            var mutations: [String: (inout OpenClawChatSessionEntry) -> Void] = [:]
            func add<T: Decodable>(_ name: String, _ path: WritableKeyPath<OpenClawChatSessionEntry, T?>) throws {
                let key = Key(name)
                guard container.contains(key) else { return }
                let value = try container.decodeNil(forKey: key) ? nil : container.decode(T.self, forKey: key)
                mutations[name] = { $0[keyPath: path] = value }
            }
            try add("pinned", \.pinned)
            try add("archived", \.archived)
            try add("unread", \.unread)
            try add("hasActiveRun", \.hasActiveRun)
            try add("hasActiveSubagentRun", \.hasActiveSubagentRun)
            try add("pinnedAt", \.pinnedAt)
            try add("snoozedUntil", \.snoozedUntil)
            try add("label", \.label)
            try add("autoLabel", \.autoLabel)
            try add("displayName", \.displayName)
            try add("agentId", \.agentId)
            try add("category", \.category)
            try add("parentSessionKey", \.parentSessionKey)
            try add("childSessions", \.childSessions)
            try add("activeRunIds", \.activeRunIds)
            try add("visibility", \.visibility)
            try add("sharingRole", \.sharingRole)
            try add("origin", \.origin)
            try add("deliveryContext", \.deliveryContext)
            try add("model", \.model)
            try add("reasoningLevel", \.reasoningLevel)
            try add("totalTokens", \.totalTokens)
            self.container = container
            self.mutations = mutations
            self.residualKeys = container.allKeys.filter { mutations[$0.stringValue] == nil }
        }
    }

    private struct RowDecoder: Decoder {
        let base: Decoder
        let sources: [String: KeyedDecodingContainer<Key>]
        var codingPath: [CodingKey] {
            self.base.codingPath
        }

        var userInfo: [CodingUserInfoKey: Any] {
            self.base.userInfo
        }

        func container<K: CodingKey>(keyedBy _: K.Type) throws -> KeyedDecodingContainer<K> {
            KeyedDecodingContainer(Container<K>(decoder: self))
        }

        func unkeyedContainer() throws -> UnkeyedDecodingContainer {
            try self.base.unkeyedContainer()
        }

        func singleValueContainer() throws -> SingleValueDecodingContainer {
            try self.base.singleValueContainer()
        }
    }

    private struct Container<K: CodingKey>: KeyedDecodingContainerProtocol {
        typealias Key = K
        let decoder: RowDecoder
        var codingPath: [CodingKey] {
            self.decoder.codingPath
        }

        var allKeys: [K] {
            self.decoder.sources.keys.compactMap(K.init(stringValue:))
        }

        func contains(_ key: K) -> Bool {
            self.decoder.sources[key.stringValue] != nil
        }

        private func source(for key: K) throws -> KeyedDecodingContainer<ChatSessionSharedFacts.Key> {
            guard let source = self.decoder.sources[key.stringValue] else {
                throw DecodingError.keyNotFound(key, .init(
                    codingPath: self.codingPath, debugDescription: "Missing session field"))
            }
            return source
        }

        func decodeNil(forKey key: K) throws -> Bool {
            try self.source(for: key).decodeNil(forKey: .init(key.stringValue))
        }

        func decode<T: Decodable>(_ type: T.Type, forKey key: K) throws -> T {
            try self.source(for: key).decode(type, forKey: .init(key.stringValue))
        }

        func decodeIfPresent<T: Decodable>(_ type: T.Type, forKey key: K) throws -> T? {
            try self.decoder.sources[key.stringValue]?.decodeIfPresent(type, forKey: .init(key.stringValue))
        }

        func nestedContainer<NestedKey: CodingKey>(
            keyedBy type: NestedKey.Type, forKey key: K) throws -> KeyedDecodingContainer<NestedKey>
        {
            try self.source(for: key).nestedContainer(keyedBy: type, forKey: .init(key.stringValue))
        }

        func nestedUnkeyedContainer(forKey key: K) throws -> UnkeyedDecodingContainer {
            try self.source(for: key).nestedUnkeyedContainer(forKey: .init(key.stringValue))
        }

        func superDecoder() throws -> Decoder {
            self.decoder.base
        }

        func superDecoder(forKey key: K) throws -> Decoder {
            try self.source(for: key).superDecoder(forKey: .init(key.stringValue))
        }
    }
}
