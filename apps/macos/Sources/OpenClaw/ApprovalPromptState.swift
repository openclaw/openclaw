import Foundation
import Observation
import OpenClawKit

/// Presentation owners publish their pending state; automation never resolves it.
@MainActor
@Observable
final class ApprovalPromptState {
    static let shared = ApprovalPromptState()
    private var sources: Set<UUID> = []

    /// A prompt may open and close entirely between stream start and finish.
    private var recordingGeneration = UUID()

    func beginScreenRecording() throws -> UUID {
        try self.checkScreenCapture(excludesApplication: false)
        return self.recordingGeneration
    }

    func validateScreenRecording(_ generation: UUID) throws {
        guard generation == self.recordingGeneration else {
            throw ComputerActionService.ComputerActionError.refused(
                "A human approval prompt interrupted screen recording")
        }
    }

    var isPending: Bool {
        !self.sources.isEmpty
    }

    func setPending(_ pending: Bool, source: UUID) {
        if pending {
            if self.sources.isEmpty {
                self.recordingGeneration = UUID()
            }
            self.sources.insert(source)
        } else {
            self.sources.remove(source)
        }
    }

    func checkScreenCapture(excludesApplication: Bool) throws {
        if !excludesApplication {
            try self.checkComputerAction(.screenshot)
        }
    }

    func checkComputerAction(_ action: OpenClawComputerAction) throws {
        switch action {
        case .listApps, .listWindows, .getCursorPosition:
            return
        default:
            guard !self.isPending else {
                throw ComputerActionService.ComputerActionError.refused(
                    "A human approval prompt is open on this Mac; wait for the user to answer it")
            }
        }
    }
}
