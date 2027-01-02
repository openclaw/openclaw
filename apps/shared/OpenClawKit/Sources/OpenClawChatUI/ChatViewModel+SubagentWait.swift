import Foundation

/// A chat whose own turn has ended while a helper session it started is still running.
struct ChatSubagentWait: Equatable {
    struct Child: Equatable {
        let key: String
        let name: String
    }

    /// Name a single known unfinished helper; the roster may still be partial.
    let child: Child?

    static func isWaiting(_ session: OpenClawChatSessionEntry?, runActive: Bool) -> Bool {
        guard let session, !runActive, session.archived != true else { return false }
        return session.hasActiveSubagentRun == true && !session.isRunStateActive
    }

    static func resolve(
        session: OpenClawChatSessionEntry?,
        sessions: [OpenClawChatSessionEntry],
        runActive: Bool) -> ChatSubagentWait?
    {
        guard let session, isWaiting(session, runActive: runActive) else { return nil }
        let running = sessions.filter { row in
            guard row.key != session.key, row.archived != true,
                  row.isRunStateActive || row.hasActiveSubagentRun == true
            else { return false }
            if let parent = row.parentSessionKey ?? row.spawnedBy { return parent == session.key }
            return session.childSessions?.contains(row.key) == true
        }
        let child = running.count == 1 ? running.first : nil
        return ChatSubagentWait(child: child.map {
            Child(key: $0.key, name: ChatSessionSidebarModel.displayName(for: $0))
        })
    }
}

extension OpenClawChatSessionEntry {
    /// Match src/shared/session-run-state.ts: terminal status wins over stale liveness.
    var isRunStateActive: Bool {
        if let status = self.status, status != "queued", status != "running" { return false }
        return self.hasActiveRun ?? (self.status == "running" || self.status == "queued")
    }
}

extension OpenClawChatViewModel {
    var subagentWait: ChatSubagentWait? {
        ChatSubagentWait.resolve(
            session: self.currentSessionEntry(),
            sessions: self.sessions,
            runActive: self.hasBlockingRunActivity)
    }

    #if os(iOS)
    var transcriptSubagentWait: ChatSubagentWait? {
        guard ChatSubagentWait.isWaiting(self.currentSessionEntry(), runActive: self.hasBlockingRunActivity) else {
            return nil
        }
        guard self.activityChildren.completedRequest == self.activityChildrenRequest else {
            return ChatSubagentWait(child: nil)
        }
        var working = self.activityChildren.rows.values.lazy.filter { !ChatActivityChild.state(of: $0).isFinished }
            .makeIterator()
        guard let first = working.next() else { return nil }
        guard working.next() == nil else { return ChatSubagentWait(child: nil) }
        return ChatSubagentWait(child: .init(key: first.key, name: ChatActivityChild.name(for: first)))
    }
    #endif
}
