#if os(iOS)
import SwiftUI

extension OpenClawChatViewModel {
    func goalResumeBusy(_ status: OpenClawChatSessionGoal.Status?) -> Bool {
        status != .active && (self.hasBlockingRunActivity || self.isSending)
    }

    var goalChangeFailure: String {
        self.goalActivity.operation != nil
            ? String(localized: "Couldn’t confirm the change. Check whether it went through.")
            : String(localized: "Couldn’t change the goal. Review its status and try again.")
    }
}

extension View {
    func goalDeleteConfirmation(isPresented: Binding<Bool>, perform: @escaping () -> Void) -> some View {
        self.confirmationDialog(Text("Delete this goal?"), isPresented: isPresented, titleVisibility: .visible) {
            Button(role: .destructive, action: perform) { Text("Delete goal") }
            Button(role: .cancel) {} label: { Text("Cancel") }
        }
    }
}

struct ChatGoalPillTarget: Hashable {
    let session: OpenClawChatSessionTarget
    let generation: UInt64
    let connection: UInt64
    let sessionID: String
    let goalID: String
    let status: OpenClawChatSessionGoal.Status

    @MainActor
    init?(_ model: OpenClawChatViewModel) {
        guard model.canManageGoal, let sessionID = model.sessionId,
              let row = model.currentSessionEntry(), row.sessionId == nil || row.sessionId == sessionID,
              let goal = row.goal, goal.isPresentable, let id = goal.id, let status = goal.status else { return nil }
        self.session = model.currentSessionTarget
        self.generation = model.sessionGeneration
        self.connection = model.sessionMetadataGeneration
        self.sessionID = sessionID
        self.goalID = id
        self.status = status
    }

    @MainActor
    func matchesGoal(in model: OpenClawChatViewModel) -> Bool {
        guard self.session == model.currentSessionTarget, self.generation == model.sessionGeneration,
              self.sessionID == model.sessionId, let row = model.currentSessionEntry() else { return false }
        return row.goal?.id == self.goalID && (row.sessionId == nil || row.sessionId == self.sessionID)
    }

    @MainActor
    func allows(_ action: OpenClawChatGoalMutation.Action, in model: OpenClawChatViewModel) -> Bool {
        guard self == Self(model), !model.goalActivity.pending,
              model.goalActivity.operation?.goalID != self.goalID else { return false }
        switch action {
        case .pause: return self.status == .active
        case .resume: return self.status != .active && !model.goalResumeBusy(self.status)
        case .clear: return true
        case .edit: return false
        }
    }
}

struct ChatGoalPillMenu: ViewModifier {
    let viewModel: OpenClawChatViewModel
    let target: ChatGoalPillTarget
    @Binding var failedGoal: ChatGoalPillTarget?
    @State private var controls = (update: false, clear: false)
    @State private var confirmsDelete = false

    func body(content: Content) -> some View {
        let active = self.target.status == .active
        let action: OpenClawChatGoalMutation.Action = active ? .pause : .resume
        content
            .contextMenu {
                if self.controls.update, self.target.allows(action, in: self.viewModel) {
                    Button { self.perform(action) } label: {
                        Label(
                            active ? LocalizedStringKey("Pause") : LocalizedStringKey("Resume"),
                            systemImage: active ? "pause.fill" : "play.fill")
                    }
                }
                if self.controls.clear, self.target.allows(.clear, in: self.viewModel) {
                    Button(role: .destructive) { self.confirmsDelete = true } label: {
                        Label("Clear Goal", systemImage: "trash")
                    }
                }
            }
            .menuOrder(.fixed)
            .tint(.primary)
            .goalDeleteConfirmation(isPresented: self.$confirmsDelete) { self.perform(.clear) }
            .task {
                guard let transport = self.viewModel.transport as? any OpenClawChatGoalTransport else { return }
                let controls = await transport.goalControls()
                guard !Task.isCancelled else { return }
                self.controls = controls
            }
    }

    private func perform(_ action: OpenClawChatGoalMutation.Action) {
        Task {
            guard self.target.allows(action, in: self.viewModel),
                  let transport = self.viewModel.transport as? any OpenClawChatGoalTransport else { return }
            let controls = await transport.goalControls()
            guard self.target.allows(action, in: self.viewModel),
                  action == .clear ? controls.clear : controls.update else { return }
            do {
                try await self.viewModel.applyGoalAction(action, to: self.target.goalID)
            } catch {
                if self.target.matchesGoal(in: self.viewModel) { self.failedGoal = self.target }
            }
        }
    }
}
#endif
