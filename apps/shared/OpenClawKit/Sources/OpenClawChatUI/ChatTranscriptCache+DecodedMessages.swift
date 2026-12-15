import Foundation
import GRDB

final class DecodedTranscriptMessages: TransactionObserver {
    final class Entry {
        fileprivate let partition: [Data]
        fileprivate let json: Data
        fileprivate let message: OpenClawChatMessage

        fileprivate init(partition: [Data], json: Data, message: OpenClawChatMessage) {
            self.partition = partition
            self.json = json
            self.message = message
        }
    }

    let entries = NSCache<NSNumber, Entry>()

    init() {
        let mebibyte = 1024 * 1024
        let budget = Int(ProcessInfo.processInfo.physicalMemory / 256)
        self.entries.totalCostLimit = min(24 * mebibyte, max(8 * mebibyte, budget))
    }

    func message(
        rowID: Int64, partition: [Data], json: Data, decoder: JSONDecoder) throws -> OpenClawChatMessage
    {
        let key = NSNumber(value: rowID)
        if let entry = self.entries.object(forKey: key), entry.partition == partition, entry.json == json {
            var message = entry.message
            message.id = UUID()
            return message
        }
        let message = try decoder.decode(OpenClawChatMessage.self, from: json)
        let cost = json.count * 2 + MemoryLayout<OpenClawChatMessage>.stride +
            message.content.count * MemoryLayout<OpenClawChatMessageContent>.stride
        if cost <= self.entries.totalCostLimit {
            self.entries.setObject(Entry(partition: partition, json: json, message: message), forKey: key, cost: cost)
        }
        return message
    }

    func observes(eventsOfKind eventKind: DatabaseEventKind) -> Bool {
        eventKind.tableName == "cached_messages"
    }

    func databaseDidChange(with event: DatabaseEvent) {
        self.entries.removeObject(forKey: NSNumber(value: event.rowID))
    }

    func databaseDidCommit(_: Database) {}
    func databaseDidRollback(_: Database) {}
}
