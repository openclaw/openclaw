import Foundation
import OpenClawKit

enum ChatMediaPlaybackLoader {
    typealias Load = @MainActor @Sendable () async throws -> OpenClawChatLoadedMedia?
    typealias Sleep = @MainActor @Sendable (Duration) async throws -> Void

    @MainActor
    static func load(
        request: Load,
        onPreparing: @MainActor @Sendable () -> Void,
        defaults: UserDefaults = .standard,
        sleep: Sleep = { try await Task.sleep(for: $0) }) async throws -> OpenClawChatLoadedMedia?
    {
        var remaining = Duration.milliseconds(NativeTimeouts.milliseconds(
            "chat.mediaPreparation", default: 120_000, defaults: defaults))
        var retryDelay = Duration.seconds(1)
        while true {
            try Task.checkCancellation()
            let loaded = try await request()
            try Task.checkCancellation()
            guard case .preparing = loaded else { return loaded }
            onPreparing()
            guard remaining > .zero else { return nil }
            let delay = min(remaining, retryDelay)
            try await sleep(delay)
            remaining -= delay
            retryDelay = min(retryDelay * 2, .seconds(15))
        }
    }
}
