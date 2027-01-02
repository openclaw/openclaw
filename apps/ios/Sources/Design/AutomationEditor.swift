import OpenClawKit
import SwiftUI

struct AutomationEditor: View {
    let gateway: AutomationGateway
    let job: AutomationGateway.Definition?
    let agentID: String?
    let saved: (AutomationGateway.Definition) -> Void
    private let key: AutomationFormDraft.Key
    @State private var original: AutomationFormDraft
    @State private var draft: AutomationFormDraft
    @State private var expanded: Component?
    @State private var saving = false
    @State private var discard = false
    @State private var errorText: String?
    @Environment(\.dismiss) private var dismiss
    private enum Component { case date, time }

    init(
        gateway: AutomationGateway,
        job: AutomationGateway.Definition? = nil,
        agentID: String?,
        example: AutomationExample? = nil,
        saved: @escaping (AutomationGateway.Definition) -> Void)
    {
        self.gateway = gateway
        self.job = job
        self.agentID = agentID
        self.saved = saved
        let key = job.map { AutomationFormDraft.Key.edit(jobID: $0.id, revision: $0.configRevision) }
            ?? .create(agentID: agentID, exampleID: example?.id)
        self.key = key
        let savedDraft = gateway.drafts.automations[key]
        let initial = savedDraft?.original ?? example?.draft() ?? AutomationFormDraft(job: job)
        self._original = State(initialValue: initial)
        self._draft = State(initialValue: savedDraft?.draft ?? initial)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    // A blank new automation is named by the Gateway from its prompt; an example keeps its name.
                    if self.job != nil || !self.original.name.isEmpty {
                        TextField(text: self.$draft.name, prompt: Text("Name").font(OpenClawType.headline)) {
                            Text("Name").font(OpenClawType.headline)
                        }
                        .font(OpenClawType.headline).accessibilityIdentifier("automation.name")
                    }
                    if self.job == nil || self.job?.instructionsKey != nil {
                        TextField(
                            text: self.$draft.instructions,
                            prompt: Text("What should the agent do?").font(OpenClawType.body),
                            axis: .vertical)
                        {
                            Text("Instructions").font(OpenClawType.body)
                        }.font(OpenClawType.body).lineLimit(self.job == nil ? 3...8 : 2...8)
                            .accessibilityIdentifier("automation.instructions")
                    }
                }
                Section {
                    Picker(selection: self.$draft.frequency) {
                        ForEach(
                            AutomationFormDraft.Frequency.allCases
                                .filter { $0 != .existing || self.original.frequency == .existing },
                            id: \.self)
                        { value in
                            Text(verbatim: value.title).font(OpenClawType.body).tag(value)
                        }
                    } label: { Text("Repeat").font(OpenClawType.body) }.tint(Color.secondary)
                    if self.draft.frequency == .weekly {
                        Picker(selection: self.$draft.weekday) {
                            ForEach(0..<7, id: \.self) { day in
                                Text(verbatim: Calendar.current.weekdaySymbols[day]).font(OpenClawType.body).tag(day)
                            }
                        } label: { Text("Day").font(OpenClawType.body) }.tint(Color.secondary)
                    }
                    if self.draft.frequency != .existing, self.draft.frequency != .hourly {
                        HStack {
                            Text(self.draft.frequency == .once ? "Run at" : "Time").font(OpenClawType.body)
                            Spacer()
                            if self.draft.frequency == .once { self.pill(.date) }
                            self.pill(.time)
                        }
                        if let expanded = self.expanded {
                            if expanded == .date, self.draft.frequency == .once {
                                DatePicker(selection: self.$draft.date, in: Date.now..., displayedComponents: .date) {
                                    Text("Date").font(OpenClawType.body)
                                }
                                .datePickerStyle(.graphical).labelsHidden()
                            } else if expanded == .time {
                                let minimum: Date = self.draft.frequency == .once ? .now : .distantPast
                                DatePicker(
                                    selection: self.$draft.date,
                                    in: minimum...,
                                    displayedComponents: .hourAndMinute)
                                {
                                    Text("Time").font(OpenClawType.body)
                                }
                                .datePickerStyle(.wheel).labelsHidden().frame(maxWidth: .infinity)
                            }
                        }
                    } else if let job {
                        Text(verbatim: job.scheduleLabel).font(OpenClawType.body).foregroundStyle(.secondary)
                    }
                } header: { Text("Schedule").font(OpenClawType.footnote) }
                    footer: {
                        if self.draft.frequency == .once, self.draft.date <= .now,
                           self.job == nil || self.draft.frequency != self.original.frequency || self.draft.date != self
                               .original.date
                        {
                            Text("Choose a future date and time.").font(OpenClawType.footnote)
                        } else if self.draft.frequency != .existing,
                                  self.draft.zone.identifier != TimeZone.current.identifier
                        {
                            let zone = self.draft.zone.localizedName(for: .generic, locale: .current) ?? self.draft.zone
                                .identifier
                            Text(verbatim: String(format: String(localized: "Time zone: %@"), zone))
                                .font(OpenClawType.footnote)
                        }
                    }
                Section {
                    Picker(selection: self.$draft.target) {
                        Text("New chat each run").font(OpenClawType.body).tag("isolated")
                        Text("Main chat").font(OpenClawType.body).tag("main")
                        if !["isolated", "main"]
                            .contains(self.original.target)
                        {
                            Text(self.original.target == "current" ? "Original chat" : "Linked chat")
                                .font(OpenClawType.body).tag(self.original.target)
                        }
                    } label: { Text("Run in").font(OpenClawType.body) }.tint(Color.secondary)
                        .disabled(self.job != nil && self.job?.payload["kind"]?.stringValue != "agentTurn" || self.job?
                            .payloadSource != nil)
                } footer: {
                    Text(Self.targetDescription(self.draft.target)).font(OpenClawType.footnote)
                }
                if let errorText {
                    Text(verbatim: errorText).font(OpenClawType.footnote).foregroundStyle(OpenClawBrand.danger)
                }
            }
            .disabled(self.saving).environment(\.timeZone, self.draft.zone)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: self.draft) { _, draft in
                self.gateway.drafts.automations[self.key] = draft == self.original ? nil : (self.original, draft)
            }
            .onChange(of: self.draft.frequency) { self.expanded = nil }
            .navigationTitle(self.job == nil ? "New automation" : "Edit automation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { if self.draft == self.original { self.dismiss() } else { self.discard = true } } label: {
                        Image(systemName: "xmark")
                    }
                    .accessibilityLabel(Text("Cancel")).disabled(self.saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { Task { await self.save() } } label: {
                        if self.saving {
                            ProgressView()
                        } else {
                            Text(self.job == nil ? "Create" : "Save").font(OpenClawType.headline)
                        }
                    }.buttonStyle(.borderedProminent).accessibilityIdentifier("automation.save")
                        .disabled(self
                            .saving || (self.job != nil && self.original == self.draft) || (try? self.draft.parameters(
                                job: self.job,
                                original: self.original,
                                agentID: self.agentID)) == nil)
                }
            }
            .interactiveDismissDisabled(self.saving || self.original != self.draft)
            .tint(Color.primary)
            .alert("Discard changes?", isPresented: self.$discard) {
                Button(role: .cancel) {} label: { Text("Keep editing").font(OpenClawType.body) }
                Button(role: .destructive) { self.finish() } label: { Text("Discard").font(OpenClawType.body) }
            }
        }
    }

    /// Says where each run happens and where its reply appears, without opening the menu.
    private static func targetDescription(_ target: String) -> LocalizedStringResource {
        switch target {
        case "isolated": "Each run starts a new chat."
        case "main": "Runs and replies in the agent’s main chat."
        case "current": "Runs and replies in the chat where it was created."
        default: "Runs and replies in a specific existing chat."
        }
    }

    private func pill(_ component: Component) -> some View {
        var format = Date.FormatStyle(
            date: component == .date ? .abbreviated : .omitted,
            time: component == .time ? .shortened : .omitted)
        format.timeZone = self.draft.zone
        return Button { withAnimation { self.expanded = self.expanded == component ? nil : component } } label: {
            Text(self.draft.date, format: format).font(OpenClawType.subheadMedium)
                .foregroundStyle(Color.primary)
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background(
                    Color(uiColor: self.expanded == component ? .systemFill : .tertiarySystemFill),
                    in: Capsule())
        }.buttonStyle(.borderless).accessibilityIdentifier(component == .time ? "automation.time" : "automation.date")
    }

    private func finish() {
        self.gateway.drafts.automations[self.key] = nil
        self.dismiss()
    }

    private func save() async {
        guard !self.saving else { return }
        self.saving = true
        defer { self.saving = false }
        do {
            let params = try self.draft.parameters(job: self.job, original: self.original, agentID: self.agentID)
            let result = try await self.gateway.read(
                AutomationGateway.Definition.self,
                self.job == nil ? "cron.add" : "cron.update",
                params)
            self.saved(result)
            self.finish()
        } catch { self.errorText = error.localizedDescription }
    }
}

extension AutomationGateway.Definition {
    var scheduleLabel: String {
        let s = self.schedule
        let row = ChatInfoAutomation(
            id: self.id,
            name: self.name,
            enabled: self.enabled,
            schedule: .init(
                kind: s["kind"]?.stringValue ?? "",
                expr: s["expr"]?.stringValue,
                at: s["at"]?.stringValue,
                everyMs: s["everyMs"]?.intValue))
        let label = row.timing(ChatInfoAutomationSchedule()) ?? String(localized: "Custom schedule")
        if let zone = s["tz"]?.stringValue, zone != TimeZone.current.identifier { return "\(label) · \(zone)" }
        return label
    }
}
