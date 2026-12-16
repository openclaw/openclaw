import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

struct WatchReplyCoordinatorRecoveryTests {
    @MainActor
    @Test func `recovery snapshot preserves phone work and excludes acknowledged Watch receipts`() async throws {
        let fixture = try await WatchDeliveryFixture()
        do {
            let queuedPhone = fixture.command()
            let terminalPhone = fixture.command()
            let terminalWatch = fixture.command()
            let acknowledgedWatch = fixture.command()
            let now = WatchMessagingPayloadCodec.nowMs()
            _ = try await fixture.journal.admit(queuedPhone, nowMs: now, destination: .phone)
            for (command, destination) in [
                (terminalPhone, OpenClawWatchMessageReceiptDestination.phone),
                (terminalWatch, .watch),
                (acknowledgedWatch, .watch),
            ] {
                _ = try await fixture.journal.admit(command, nowMs: now, destination: destination)
                let claim = try #require(try await fixture.journal.claim(command, nowMs: now))
                #expect(try await fixture.journal.recordTerminal(
                    claim, outcome: .uncertain(message: "Synthetic interruption"), nowMs: now) == .applied)
            }
            let receipt = try #require(try await fixture.journal.pendingReceipts().first {
                $0.commandId == acknowledgedWatch.commandId
            }?.receipt)
            let terminal = try #require(receipt.terminal)
            try await fixture.coordinator.acknowledge(.init(
                context: acknowledgedWatch.context,
                commandId: acknowledgedWatch.commandId,
                receiptId: terminal.receiptId))

            let snapshot = try await fixture.journal.recoverySnapshot()
            #expect(Set(snapshot.entries.map(\.commandId)) == Set([
                queuedPhone.commandId, terminalPhone.commandId, terminalWatch.commandId, acknowledgedWatch.commandId,
            ]))
            #expect(snapshot.pendingReceipts.map(\.commandId) == [terminalWatch.commandId])
            let phone = try #require(snapshot.entries.first { $0.commandId == queuedPhone.commandId })
            #expect(phone.phase == .queued)
            #expect(phone.destination == .phone)
        } catch {
            await fixture.close()
            throw error
        }
        await fixture.close()
    }
}
