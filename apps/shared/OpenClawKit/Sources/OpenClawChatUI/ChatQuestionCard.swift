import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI

public enum OpenClawQuestionCardStatus: Sendable, Equatable {
    case pending
    case submitting
    case answered
    case answeredElsewhere
    case expired
    case cancelled
    case unavailable
}

@MainActor
@Observable
public final class OpenClawQuestionCardModel: Identifiable {
    public let id: String
    public private(set) var record: QuestionRecord {
        didSet { self.discardTerminalDrafts() }
    }

    public private(set) var isSubmitting = false
    public private(set) var isSkipping = false
    public private(set) var wasAnsweredLocally = false
    public private(set) var errorText: String?
    public private(set) var selectedOptions: [String: Set<String>] = [:]
    public private(set) var otherText: [String: String] = [:]
    public private(set) var isLocallyExpired = false {
        didSet { self.discardTerminalDrafts() }
    }

    public private(set) var isRecoveryUnavailable = false {
        didSet { self.discardTerminalDrafts() }
    }

    var awaitsDesktopConfirmation = false
    private var allowedHostsDraft: String?

    public init(record: QuestionRecord) {
        self.id = record.id
        self.record = record
        guard record.status == .pending else { return }
        for question in record.questions where question.issecret != true {
            guard let defaults = question.defaultanswers else { continue }
            let values = Set(question.options.map { $0.value ?? $0.label })
            self.selectedOptions[question.questionid] = Set(defaults.filter { values.contains($0) })
            self.otherText[question.questionid] = defaults.filter { !values.contains($0) }
                .joined(separator: question.answerformat == "lines" ? "\n" : "")
        }
    }

    @discardableResult
    public func apply(record: QuestionRecord) -> Bool {
        guard record.id == self.id else { return false }
        self.awaitsDesktopConfirmation = false
        let nextRecord = self.preservingKnownAnswers(in: record)
        guard !((self.record.status != .pending || self.isRecoveryUnavailable) && record.status == .pending),
              !Self.recordsMatch(self.record, nextRecord)
        else { return false }
        self.record = nextRecord
        self.isSubmitting = self.isSubmitting && nextRecord.status == .pending
        self.isSkipping = self.isSkipping && nextRecord.status == .pending
        self.isLocallyExpired = false
        self.isRecoveryUnavailable = false
        return true
    }

    private func preservingKnownAnswers(in record: QuestionRecord) -> QuestionRecord {
        guard record.status == .answered, record.answers == nil, let answers = self.record.answers else {
            return record
        }
        return QuestionRecord(
            id: record.id,
            message: record.message,
            questions: record.questions,
            agentid: record.agentid,
            sessionkey: record.sessionkey,
            runid: record.runid,
            createdatms: record.createdatms,
            expiresatms: record.expiresatms,
            status: record.status,
            answers: answers,
            resolvedby: record.resolvedby)
    }

    public func status(at date: Date = Date()) -> OpenClawQuestionCardStatus {
        if self.isRecoveryUnavailable { return .unavailable }
        switch self.record.status {
        case .answered:
            return self.wasAnsweredLocally ? .answered : .answeredElsewhere
        case .cancelled:
            return .cancelled
        case .expired:
            return .expired
        case .pending:
            if self.isLocallyExpired || date.timeIntervalSince1970 * 1000 >= Double(self.record.expiresatms) {
                return .expired
            }
            return self.isSubmitting ? .submitting : .pending
        }
    }

    public func remainingSeconds(at date: Date = Date()) -> Int {
        max(0, Int(ceil(Double(self.record.expiresatms) / 1000 - date.timeIntervalSince1970)))
    }

    #if os(iOS)
    func answerAnchor(in cells: [ChatAssistantListCell]) -> Int? {
        guard !self.isSubmitting, self.status() != .pending else { return nil }
        let created = Double(self.record.createdatms)
        return cells.last { cell in
            guard let part = cell.part else { return false }
            let message: OpenClawChatMessage? = switch part {
            case let .row(.message(message)): message
            case let .row(.completedWork(work)): work.messages.first
            default: nil
            }
            guard let timestamp = message?.timestamp ?? part.timestamp, timestamp <= created else { return false }
            guard let run = self.record.runid, let owner = message?.workRunID ?? part.runID else { return true }
            return owner == run
        }?.position
    }
    #endif

    public func toggleOption(questionID: String, value: String) {
        guard let question = self.record.questions.first(where: { $0.questionid == questionID }),
              question.options.contains(where: { ($0.value ?? $0.label) == value }),
              self.status() == .pending
        else { return }
        var selected = self.selectedOptions[questionID] ?? []
        if question.multiselect == true {
            if selected.contains(value) {
                selected.remove(value)
            } else {
                selected.insert(value)
            }
        } else {
            selected = selected == [value] ? [] : [value]
            if !selected.isEmpty, question.allowcomment != true {
                self.otherText[questionID] = ""
            }
        }
        self.selectedOptions[questionID] = selected
        self.errorText = nil
    }

    @discardableResult
    public func toggleOption(questionID: String, optionNumber: Int) -> Bool {
        guard let question = self.record.questions.first(where: { $0.questionid == questionID }),
              self.status() == .pending,
              (1...4).contains(optionNumber),
              question.options.indices.contains(optionNumber - 1)
        else { return false }
        let option = question.options[optionNumber - 1]
        self.toggleOption(questionID: questionID, value: option.value ?? option.label)
        return true
    }

    public func setOtherText(questionID: String, value: String) {
        guard let question = self.record.questions.first(where: { $0.questionid == questionID }),
              question.options.isEmpty || question.isother == true,
              self.status() == .pending
        else { return }
        self.otherText[questionID] = value
        let hasText = question.issecret == true || question.presentation == "form" ? !value.isEmpty : !value
            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if question.multiselect != true, question.allowcomment != true, hasText {
            self.selectedOptions[questionID] = []
        }
        self.errorText = nil
    }

    public var secretStoreAllowedHostsText: String {
        get {
            self.allowedHostsDraft ?? self.record.questions.first?.secretstore?.allowedhosts?
                .joined(separator: ", ") ?? ""
        }
        set {
            guard self.status() == .pending else { return }
            self.allowedHostsDraft = newValue
            self.errorText = nil
        }
    }

    public var secretStoreAllowedHosts: [String]? {
        guard self.record.questions.first?.secretstore?.kind.value as? String == "secret" else { return nil }
        return self.secretStoreAllowedHostsText.split { $0 == "," || $0.isWhitespace }.map(String.init)
    }

    private func discardTerminalDrafts() {
        guard self.record.status != .pending || self.isLocallyExpired || self.isRecoveryUnavailable else { return }
        // Every terminal producer, including remote recovery and the expiry timer, retires raw input here.
        self.otherText.removeAll()
        self.selectedOptions.removeAll()
        self.allowedHostsDraft = nil
    }

    public var canSubmit: Bool {
        self.status() == .pending && self.answers() != nil
    }

    public func beginSubmission() -> [String: [String]]? {
        guard let answers = self.answers(), self.status() == .pending else { return nil }
        self.isSubmitting = true
        self.isSkipping = false
        self.errorText = nil
        return answers
    }

    public func beginSkip() -> Bool {
        guard self.status() == .pending else { return false }
        self.isSubmitting = true
        self.isSkipping = true
        self.errorText = nil
        return true
    }

    public func markAnsweredLocally(answers: QuestionAnswers) {
        self.wasAnsweredLocally = true
        self.apply(resolved: .init(id: self.id, status: .answered, answers: answers))
    }

    public func markSkippedLocally() {
        self.apply(resolved: .init(id: self.id, status: .cancelled))
    }

    // periphery:ignore - Public completion API for package consumers reconciling external answers.
    public func markAnsweredElsewhere() {
        self.apply(resolved: .init(id: self.id, status: .answered))
    }

    @discardableResult
    public func markRecoveryUnavailable() -> Bool {
        guard !self.isRecoveryUnavailable else { return false }
        self.isSubmitting = false
        self.isSkipping = false
        self.isLocallyExpired = false
        self.isRecoveryUnavailable = true
        return true
    }

    public func apply(resolved: OpenClawQuestionResolvedEvent) {
        guard resolved.id == self.id else { return }
        self.isSubmitting = false
        self.isSkipping = false
        self.isLocallyExpired = false
        self.isRecoveryUnavailable = false
        self.record = QuestionRecord(
            id: self.record.id,
            message: self.record.message,
            questions: self.record.questions,
            agentid: self.record.agentid,
            sessionkey: self.record.sessionkey,
            runid: self.record.runid,
            createdatms: self.record.createdatms,
            expiresatms: self.record.expiresatms,
            status: resolved.status,
            answers: resolved.answers ?? self.record.answers,
            resolvedby: self.record.resolvedby)
    }

    public func failSubmission(_ message: String, preserveSecretDraft: Bool = false) {
        if !preserveSecretDraft {
            for question in self.record.questions where question.issecret == true {
                self.otherText.removeValue(forKey: question.questionid)
            }
        }
        self.isSubmitting = false
        self.isSkipping = false
        self.errorText = message
    }

    func observeLocalExpiry(at date: Date) -> Bool {
        guard self.record.status == .pending, !self.isLocallyExpired,
              date.timeIntervalSince1970 * 1000 >= Double(self.record.expiresatms)
        else { return false }
        self.isLocallyExpired = true
        self.isSubmitting = false
        self.isSkipping = false
        return true
    }

    func localExpiryDelay(at date: Date) -> TimeInterval? {
        guard self.record.status == .pending, !self.isLocallyExpired else { return nil }
        return max(0, Double(self.record.expiresatms) / 1000 - date.timeIntervalSince1970)
    }

    /// The card's title: the question itself when it asks one, otherwise the agent's message.
    public var cardTitle: String {
        if self.record.questions.count == 1, let question = self.record.questions.first {
            return question.question
        }
        return self.record.message ?? self.record.questions.first?.question ?? ""
    }

    /// The answer a settled question shows, by option label. Nil when it was not answered or is secret.
    public func terminalAnswer(for question: Question) -> String? {
        let status = self.status()
        guard status == .answered || status == .answeredElsewhere else { return nil }
        // Secret questions never echo answer text into the persisted timeline;
        // the record only carries a synthetic marker, but masking here keeps the
        // summary honest for every secret producer, not just store-bound ones.
        guard question.issecret != true else { return nil }
        return self.answerValues(questionID: question.questionid)?.map { value in
            question.options.first(where: { ($0.value ?? $0.label) == value })?.label ?? value
        }.joined(separator: ", ")
    }

    public func terminalSummaryText(for question: Question) -> String {
        let echoedAnswers = self.terminalAnswer(for: question)
        return switch self.status() {
        case .answered:
            echoedAnswers ?? String(localized: "Answered")
        case .answeredElsewhere:
            echoedAnswers
                ?? String(localized: "Answered elsewhere")
        case .cancelled:
            String(localized: "Skipped")
        case .expired:
            String(localized: "Expired")
        case .unavailable:
            String(localized: "Unavailable")
        case .pending, .submitting:
            String(localized: "Pending")
        }
    }

    private func answers() -> [String: [String]]? {
        var result: [String: [String]] = [:]
        for question in self.record.questions {
            let selected = self.selectedOptions[question.questionid] ?? []
            var values = question.options.compactMap { option in
                let value = option.value ?? option.label
                return selected.contains(value) ? value : nil
            }
            let draft = self.otherText[question.questionid]
            let other = question.issecret == true || question.presentation == "form"
                ? draft : draft?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let other, !other.isEmpty {
                if question.answerformat == "lines" {
                    values.append(contentsOf: other.replacingOccurrences(of: "\r\n", with: "\n")
                        .components(separatedBy: "\n"))
                } else {
                    values.append(other)
                }
            }
            guard !values.isEmpty || question.allowempty == true else { return nil }
            result[question.questionid] = values
        }
        return result
    }

    private func answerValues(questionID: String) -> [String]? {
        guard let answer = self.record.answers?.answers[questionID],
              let decoded = try? GatewayPayloadDecoding.decode(answer, as: [String].self),
              !decoded.isEmpty
        else { return nil }
        return decoded
    }

    private static func recordsMatch(_ lhs: QuestionRecord, _ rhs: QuestionRecord) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return (try? encoder.encode(lhs)) == (try? encoder.encode(rhs))
    }
}

struct OpenClawQuestionCard: View {
    @Environment(\.openClawOpenQuestionDesktop) private var openDesktop
    @Bindable private var model: OpenClawQuestionCardModel
    private let onSubmit: @MainActor @Sendable (OpenClawQuestionCardModel) async -> Void
    private let onSkip: @MainActor @Sendable (OpenClawQuestionCardModel) async -> Void
    private let onExpire: @MainActor @Sendable (OpenClawQuestionCardModel) -> Void
    #if os(macOS)
    @FocusState private var focusedQuestionID: String?
    #endif

    init(
        model: OpenClawQuestionCardModel,
        onSubmit: @escaping @MainActor @Sendable (OpenClawQuestionCardModel) async -> Void,
        onSkip: @escaping @MainActor @Sendable (OpenClawQuestionCardModel) async -> Void,
        onExpire: @escaping @MainActor @Sendable (OpenClawQuestionCardModel) -> Void)
    {
        self.model = model
        self.onSubmit = onSubmit
        self.onSkip = onSkip
        self.onExpire = onExpire
    }

    var body: some View {
        let status = self.model.status()
        if status == .pending || status == .submitting {
            self.pendingCard
        } else {
            self.terminalSummary
        }
    }

    static func optionAccessibilityLabel(_ option: QuestionOption) -> String {
        guard let description = option.description?.trimmingCharacters(in: .whitespacesAndNewlines),
              !description.isEmpty
        else { return option.label }
        return "\(option.label), \(description)"
    }

    @ViewBuilder
    private func desktopAction(_ question: Question) -> some View {
        if let openDesktop,
           let handoff = self.model.desktopHandoffs.first(where: { $0.questionID == question.questionid })
        {
            Button {
                openDesktop(handoff)
            } label: {
                Label {
                    Text("Open Desktop")
                        .font(OpenClawChatTypography.body)
                } icon: {
                    Image(systemName: "display")
                }
            }
            .buttonStyle(.bordered)
            .disabled(self.model.status() != .pending)
            .accessibilityIdentifier("chat-question-open-desktop")
            Text("Take control in Desktop, then return here to choose Ready to recheck or Stop.")
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func isComment(_ question: Question) -> Bool {
        question.allowcomment == true && self.model.selectedOptions[question.questionid]?.isEmpty == false
    }

    private func answerLabel(_ question: Question) -> LocalizedStringKey {
        self.isComment(question) ? LocalizedStringKey("Comment (optional)") : LocalizedStringKey("Other answer")
    }

    #if os(iOS)
    private var pendingCard: some View {
        let status = self.model.status()
        let title = self.model.cardTitle
        return OpenClawDecisionCard(Text(verbatim: title), error: self.model.errorText) {
            OpenClawQuestionCountdown(model: self.model, onExpire: self.onExpire)
        } content: {
            VStack(alignment: .leading, spacing: 12) {
                if let message = self.model.record.message, message != title {
                    QuestionMessageText(message: message)
                        .foregroundStyle(OpenClawChatTheme.muted)
                        .padding(.horizontal, 2)
                }
                ForEach(self.model.record.questions, id: \.questionid) { question in
                    self.choices(question, showsQuestion: question.question != title)
                }
            }
        } footer: {
            Button {
                Task { await self.onSkip(self.model) }
            } label: {
                if self.model.isSkipping {
                    Text("Skipping…")
                } else {
                    Text("Skip")
                }
            }
            .buttonStyle(OpenClawDecisionButtonStyle.quiet)
            .disabled(status == .submitting)
            Button {
                Task { await self.onSubmit(self.model) }
            } label: {
                if status == .submitting, !self.model.isSkipping {
                    Text("Submitting…")
                } else {
                    Text("Submit")
                }
            }
            .buttonStyle(OpenClawDecisionButtonStyle.prominent)
            .disabled(!self.model.canSubmit || status == .submitting)
        }
    }

    /// Settled, each question stays in the history as an activity line with the outcome in words.
    private var terminalSummary: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(self.model.record.questions, id: \.questionid) { question in
                let answer = self.model.terminalAnswer(for: question)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    ChatToolRowLabel(asset: answer == nil ? "shieldQuestion" : "shieldCheck") {
                        Text(Self.summaryLine(header: question.header, answer: answer))
                    }
                    Spacer(minLength: 8)
                    if answer == nil {
                        Text(self.model.terminalSummaryText(for: question))
                            .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                            .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Question summary")
    }

    private static func summaryLine(header: String, answer: String?) -> AttributedString {
        guard let answer else { return AttributedString(header) }
        var line = AttributedString("\(header): ")
        var value = AttributedString(answer)
        value.font = OpenClawChatTypography.body(
            size: OpenClawChatTypography.transcriptBodySize,
            weight: .medium,
            relativeTo: .body)
        value.foregroundColor = OpenClawChatTheme.muted
        line.append(value)
        return line
    }

    private func choices(_ question: Question, showsQuestion: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if showsQuestion {
                Text(verbatim: question.question)
                    .font(OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
                    .padding(.horizontal, 2)
            }
            self.desktopAction(question)
            if let store = question.secretstore {
                self.secretStoreConsent(question: question, store: store)
            }
            VStack(spacing: 0) {
                ForEach(Array(question.options.enumerated()), id: \.element.label) { index, option in
                    if index > 0 { QuestionChoiceSeparator() }
                    self.choiceRow(question: question, option: option)
                }
                if question.options.isEmpty || question.isother == true {
                    if !question.options.isEmpty { QuestionChoiceSeparator() }
                    self.otherRow(question)
                }
            }
            .openClawDecisionWell()
        }
    }

    private func choiceRow(question: Question, option: QuestionOption) -> some View {
        let value = option.value ?? option.label
        let selected = self.model.selectedOptions[question.questionid]?.contains(value) == true
        return Button {
            self.model.toggleOption(questionID: question.questionid, value: value)
        } label: {
            HStack(spacing: QuestionChoiceMetrics.markerSpacing) {
                QuestionChoiceMarker(isMultiSelect: question.multiselect == true, isSelected: selected)
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: option.label)
                        .font(OpenClawChatTypography.body(
                            size: OpenClawDecisionCardMetrics.textSize,
                            weight: .regular,
                            relativeTo: .subheadline))
                        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
                    if let description = option.description, !description.isEmpty {
                        Text(verbatim: description)
                            .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                            .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .modifier(QuestionChoiceRowLayout())
        }
        .buttonStyle(.plain)
        .disabled(self.model.status() != .pending)
        .accessibilityLabel(Self.optionAccessibilityLabel(option))
        .accessibilityValue(selected ? "Selected" : "Not selected")
    }

    /// The last row: the free answer. Alone, without choices above it, it needs no marker.
    private func otherRow(_ question: Question) -> some View {
        let text = Binding(
            get: { self.model.otherText[question.questionid] ?? "" },
            set: { self.model.setOtherText(questionID: question.questionid, value: $0) })
        return HStack(spacing: QuestionChoiceMetrics.markerSpacing) {
            if !question.options.isEmpty, !self.isComment(question) {
                QuestionChoiceMarker(
                    isMultiSelect: question.multiselect == true,
                    isSelected: !text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if question.issecret == true {
                // Secret answers must never render on screen: masked entry, no
                // autocorrect/prediction capture, same submit path as free text.
                SecureField(text: text) {
                    Text("Secret value")
                }
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityLabel("Secret value")
            } else {
                TextField(self.answerLabel(question), text: text, axis: .vertical)
                    .accessibilityLabel(self.answerLabel(question))
            }
        }
        .font(OpenClawChatTypography.body(
            size: OpenClawDecisionCardMetrics.textSize,
            weight: .regular,
            relativeTo: .subheadline))
        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
        .disabled(self.model.status() != .pending)
        .modifier(QuestionChoiceRowLayout())
    }
    #else
    private var pendingCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let message = self.model.record.message {
                QuestionMessageText(message: message)
            }
            ForEach(self.model.record.questions, id: \.questionid) { question in
                self.questionSection(question)
            }
            self.footer
        }
        .padding(16)
        .background(OpenClawChatTheme.subtleCard, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(.secondary.opacity(0.2)))
    }

    private var terminalSummary: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(self.model.record.questions, id: \.questionid) { question in
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(verbatim: "\(question.header):")
                        .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .callout))
                    Text(self.model.terminalSummaryText(for: question))
                        .font(OpenClawChatTypography.body(size: 14, weight: .regular, relativeTo: .callout))
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(OpenClawChatTheme.subtleCard, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Question summary")
    }

    private func questionSection(_ question: Question) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(question.header.uppercased())
                .font(OpenClawChatTypography.captionSemiBold)
                .foregroundStyle(OpenClawChatTheme.accent)
            if question.question != self.model.record.message {
                Text(question.question)
                    .font(OpenClawChatTypography.body)
            }
            self.desktopAction(question)
            if let store = question.secretstore {
                self.secretStoreConsent(question: question, store: store)
            }
            ForEach(question.options, id: \.label) { option in
                self.optionRow(question: question, option: option)
            }
            if question.options.isEmpty || question.isother == true {
                if question.issecret == true {
                    // Secret answers must never render on screen: masked entry, no
                    // autocorrect/prediction capture, same submit path as free text.
                    SecureField(
                        text: Binding(
                            get: { self.model.otherText[question.questionid] ?? "" },
                            set: { self.model.setOtherText(questionID: question.questionid, value: $0) }))
                    {
                        Text("Secret value").font(OpenClawChatTypography.body)
                    }
                    .font(OpenClawChatTypography.body)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .disabled(self.model.status() != .pending)
                    .accessibilityLabel("Secret value")
                } else {
                    TextField(
                        self.answerLabel(question),
                        text: Binding(
                            get: { self.model.otherText[question.questionid] ?? "" },
                            set: { self.model.setOtherText(questionID: question.questionid, value: $0) }),
                        axis: .vertical)
                        .font(OpenClawChatTypography.body)
                        .textFieldStyle(.roundedBorder)
                        .disabled(self.model.status() != .pending)
                        .accessibilityLabel(self.answerLabel(question))
                }
            }
        }
        #if os(macOS)
        .focusable()
            .focused(self.$focusedQuestionID, equals: question.questionid)
            .onKeyPress(characters: .decimalDigits) { keyPress in
                guard self.focusedQuestionID == question.questionid else { return .ignored }
                return self.handleNumberKey(keyPress, question: question)
            }
            .onKeyPress(.return) {
                guard self.focusedQuestionID == question.questionid,
                      self.model.status() == .pending,
                      self.model.canSubmit
                else { return .ignored }
                Task { await self.onSubmit(self.model) }
                return .handled
            }
        #endif
    }

    private func optionRow(question: Question, option: QuestionOption) -> some View {
        let selected = self.model.selectedOptions[question.questionid]?.contains(option.value ?? option.label) == true
        return Button {
            #if os(macOS)
            self.focusedQuestionID = question.questionid
            #endif
            self.model.toggleOption(questionID: question.questionid, value: option.value ?? option.label)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: selected
                    ? (question.multiselect == true ? "checkmark.square.fill" : "largecircle.fill.circle")
                    : (question.multiselect == true ? "square" : "circle"))
                    .foregroundStyle(selected ? OpenClawChatTheme.accent : .secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label).font(OpenClawChatTypography.body)
                    if let description = option.description, !description.isEmpty {
                        Text(description)
                            .font(OpenClawChatTypography.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(self.model.status() != .pending)
        .accessibilityLabel(Self.optionAccessibilityLabel(option))
        .accessibilityValue(selected ? "Selected" : "Not selected")
    }

    @ViewBuilder
    private var footer: some View {
        let status = self.model.status()
        if status == .pending || status == .submitting {
            HStack {
                OpenClawQuestionCountdown(model: self.model, onExpire: self.onExpire)
                Spacer()
                Button {
                    Task { await self.onSkip(self.model) }
                } label: {
                    if self.model.isSkipping {
                        Text("Skipping…")
                            .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .callout))
                    } else {
                        Text("Skip")
                            .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .callout))
                    }
                }
                .buttonStyle(.bordered)
                .disabled(status == .submitting)
                Button {
                    Task { await self.onSubmit(self.model) }
                } label: {
                    if status == .submitting, !self.model.isSkipping {
                        Text("Submitting…")
                            .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .callout))
                    } else {
                        Text("Submit")
                            .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .callout))
                    }
                }
                .buttonStyle(.borderedProminent)
                #if os(iOS)
                .tint(OpenClawChatTheme.prominentFill)
                .foregroundStyle(OpenClawChatTheme.prominentForeground)
                #else
                .tint(OpenClawChatTheme.accent)
                #endif
                .disabled(!self.model.canSubmit || status == .submitting)
            }
            if let errorText = self.model.errorText {
                Text(errorText)
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(OpenClawChatTheme.danger)
            }
        }
    }

    #endif

    private func secretStoreConsent(
        question: Question,
        store: QuestionSecretStoreBinding) -> some View
    {
        let protectedSecret = store.kind.value as? String == "secret"
        let agent = self.model.record.agentid ?? String(localized: "Unknown")
        let session = self.model.record.sessionkey ?? String(localized: "Unknown")
        let kind = protectedSecret ? String(localized: "Protected secret") :
            String(localized: "Agent-readable environment")
        return VStack(alignment: .leading, spacing: 8) {
            Text(String(format: String(localized: "Requested by %@ • %@"), agent, session))
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
            Text(String(format: String(localized: "Stores %@ as %@"), store.name, kind))
                .font(OpenClawChatTypography.body)
            if let reason = store.reason, !reason.isEmpty {
                Text(reason).font(OpenClawChatTypography.body)
            }
            if let existing = question.secretstoreexisting {
                let updated = Date(timeIntervalSince1970: Double(existing.updatedatms) / 1000)
                    .formatted(date: .abbreviated, time: .shortened)
                Text(String(format: String(localized: "Replaces %@ — last updated %@"), store.name, updated))
                    .font(OpenClawChatTypography.captionSemiBold)
                    .foregroundStyle(OpenClawChatTheme.danger)
                if let updatedBy = existing.updatedby {
                    Text(String(format: String(localized: "Updated by %@"), updatedBy))
                        .font(OpenClawChatTypography.caption)
                }
            }
            if protectedSecret {
                Text("Allowed HTTPS hosts").font(OpenClawChatTypography.captionSemiBold)
                TextField(text: self.$model.secretStoreAllowedHostsText, axis: .vertical) {
                    Text("api.example.com, uploads.example.com").font(OpenClawChatTypography.body)
                }
                .font(OpenClawChatTypography.body)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .disabled(self.model.status() != .pending)
                .accessibilityLabel("Allowed HTTPS hosts")
                Text("Exact HTTPS hosts, separated by commas or spaces. Empty allows config SecretRefs only.")
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    #if os(macOS)
    private func handleNumberKey(
        _ keyPress: KeyPress,
        question: Question) -> KeyPress.Result
    {
        guard self.model.status() == .pending,
              let digit = keyPress.characters.first?.wholeNumberValue,
              self.model.toggleOption(questionID: question.questionid, optionNumber: digit)
        else { return .ignored }
        return .handled
    }
    #endif
}

private struct QuestionMessageText: View {
    let message: String

    var body: some View {
        // Copy only typography: a server-supplied link or image is never an action on a decision card.
        let parsed = (try? AttributedString(
            markdown: self.message,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(self.message)
        var styled = AttributedString()
        for (intent, range) in parsed.runs[\.inlinePresentationIntent] {
            var span = AttributedString(String(parsed[range].characters))
            span.inlinePresentationIntent = intent
            styled.append(span)
        }
        return Text(styled.characters.isEmpty ? AttributedString(self.message) : styled)
            #if os(iOS)
                .font(OpenClawChatTypography.body(
                    size: OpenClawDecisionCardMetrics.textSize,
                    weight: .regular,
                    relativeTo: .subheadline))
            #else
                .font(OpenClawChatTypography.body)
            #endif
    }
}

#if os(iOS)
private enum QuestionChoiceMetrics {
    static let markerWidth: CGFloat = 22
    static let markerSpacing: CGFloat = 10
    static let rowInset: CGFloat = 12
}

private struct QuestionChoiceMarker: View {
    let isMultiSelect: Bool
    let isSelected: Bool

    private var symbol: String {
        switch (self.isMultiSelect, self.isSelected) {
        case (true, true): "checkmark.square.fill"
        case (true, false): "square"
        case (false, true): "largecircle.fill.circle"
        case (false, false): "circle"
        }
    }

    var body: some View {
        Image(systemName: self.symbol)
            .font(.system(size: 15))
            .foregroundStyle(Color(uiColor: self.isSelected ? OpenClawIOSBrand.strongText : OpenClawIOSBrand
                    .tertiaryText))
            .frame(width: QuestionChoiceMetrics.markerWidth)
            .accessibilityHidden(true)
    }
}

/// A choice row is at least 44 pt tall, the cell's touch height.
private struct QuestionChoiceRowLayout: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, QuestionChoiceMetrics.rowInset)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, minHeight: OpenClawDecisionCardMetrics.rowHeight, alignment: .leading)
            .contentShape(Rectangle())
    }
}

/// Rows are separated from the text column on, past the marker, like a system list.
private struct QuestionChoiceSeparator: View {
    var body: some View {
        Divider()
            .padding(
                .leading,
                QuestionChoiceMetrics.rowInset + QuestionChoiceMetrics.markerWidth + QuestionChoiceMetrics
                    .markerSpacing)
    }
}
#endif

private struct OpenClawQuestionCountdown: View {
    let model: OpenClawQuestionCardModel
    let onExpire: @MainActor @Sendable (OpenClawQuestionCardModel) -> Void

    var body: some View {
        // Only the label ticks. The view model's expiry task invalidates the card at its deadline.
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let seconds = self.model.remainingSeconds(at: context.date)
            Text(String(format: "%d:%02d", seconds / 60, seconds % 60))
                #if os(macOS)
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                #endif
                // A forward wall-clock jump can beat the scheduled expiry task. Notify the same owner once.
                .onChange(of: seconds == 0, initial: true) { _, expired in
                    if expired { self.onExpire(self.model) }
                }
        }
    }
}

@MainActor
struct OpenClawQuestionCards: View {
    let viewModel: OpenClawChatViewModel
    let cards: [OpenClawQuestionCardModel]

    var body: some View {
        ForEach(self.cards) { card in
            OpenClawQuestionCard(model: card) { [weak viewModel = self.viewModel] model in
                await viewModel?.submitQuestion(model)
            } onSkip: { [weak viewModel = self.viewModel] model in
                await viewModel?.skipQuestion(model)
            } onExpire: { [weak viewModel = self.viewModel] model in
                viewModel?.expireQuestionIfNeeded(model)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private enum QuestionLookupResult {
    case record(QuestionRecord)
    case notFound
    case failed
}

extension OpenClawChatViewModel {
    /// Retained attachment controls may outlive a Gateway account, but its questions cannot.
    public func retireQuestionAuthority() {
        guard !self.isQuestionAuthorityRetired else { return }
        self.isQuestionAuthorityRetired = true
        self.questionRefreshGeneration &+= 1
        self.questionStateRevision &+= 1
        self.questionRefreshRetryTask?.cancel()
        self.questionRefreshRetryTask = nil
        for task in self.questionExpiryTasks.values {
            task.cancel()
        }
        self.questionExpiryTasks.removeAll()
        self.questionExpiryDeadlines.removeAll()
        for card in self.questionCards {
            card.markRecoveryUnavailable()
        }
        self.questionCards.removeAll()
        self.markTimelineChanged()
    }

    public var visibleQuestionCards: [OpenClawQuestionCardModel] {
        self.questionCards.filter { card in
            guard let key = card.record.sessionkey else { return true }
            return self.matchesCurrentSessionKey(
                incoming: key,
                agentId: card.record.agentid,
                current: self.sessionKey)
        }
    }

    func refreshQuestions() async {
        guard !self.isQuestionAuthorityRetired else { return }
        self.questionRefreshGeneration &+= 1
        let refreshGeneration = self.questionRefreshGeneration
        self.questionRefreshRetryTask?.cancel()
        self.questionRefreshRetryTask = nil
        await self.refreshQuestions(generation: refreshGeneration, retryIndex: 0)
    }

    private func refreshQuestions(generation refreshGeneration: UInt64, retryIndex: Int) async {
        guard refreshGeneration == self.questionRefreshGeneration else { return }
        let stateRevision = self.questionStateRevision
        // Released 2026.7.x gateways predate question.list and reject it with
        // "missing scope: operator.admin" (authorization runs before dispatch),
        // so an unadvertised method must resolve as unavailable without a call.
        if await self.transport.gatewayAdvertisesMethod("question.list") == false {
            guard self.questionRefreshSnapshotIsCurrent(
                generation: refreshGeneration,
                stateRevision: stateRevision)
            else { return }
            self.clearPendingQuestionsForUnavailableList()
            return
        }
        do {
            let records = try await self.transport.listQuestions()
            guard self.questionRefreshSnapshotIsCurrent(
                generation: refreshGeneration,
                stateRevision: stateRevision)
            else { return }
            let listedIDs = Set(records.map(\.id))
            let missingPending = self.questionCards.filter { model in
                model.record.status == .pending &&
                    !model.isRecoveryUnavailable &&
                    !listedIDs.contains(model.id)
            }
            let lookups = await self.fetchMissingQuestionLookups(missingPending)
            guard self.questionRefreshSnapshotIsCurrent(
                generation: refreshGeneration,
                stateRevision: stateRevision)
            else { return }
            let result = self.applyQuestionRefresh(records: records, lookups: lookups)
            if result.complete {
                self.questionRefreshRetryTask = nil
            } else {
                self.scheduleQuestionRefreshRetry(
                    generation: refreshGeneration,
                    retryIndex: result.changed ? 0 : retryIndex)
            }
        } catch let error as GatewayResponseError where Self.questionListIsUnavailable(error) {
            guard self.questionRefreshSnapshotIsCurrent(
                generation: refreshGeneration,
                stateRevision: stateRevision)
            else { return }
            self.clearPendingQuestionsForUnavailableList()
        } catch {
            guard self.questionRefreshSnapshotIsCurrent(
                generation: refreshGeneration,
                stateRevision: stateRevision)
            else { return }
            self.scheduleQuestionRefreshRetry(
                generation: refreshGeneration,
                retryIndex: retryIndex)
        }
    }

    private func fetchMissingQuestionLookups(
        _ models: [OpenClawQuestionCardModel]) async
        -> [(OpenClawQuestionCardModel, QuestionLookupResult)]
    {
        // The gateway enumerates pending questions only; terminal records remain addressable
        // briefly by known ID. Cards observed by this view model persist without timed eviction,
        // but session transcripts do not contain enough question data to recreate them on launch.
        var lookups: [(OpenClawQuestionCardModel, QuestionLookupResult)] = []
        for model in models {
            do {
                let record = try await self.transport.getQuestion(id: model.id)
                lookups.append((model, .record(record)))
            } catch let error as GatewayResponseError where error.detailsReason == "QUESTION_NOT_FOUND" {
                lookups.append((model, .notFound))
            } catch {
                lookups.append((model, .failed))
            }
        }
        return lookups
    }

    private func applyQuestionRefresh(
        records: [QuestionRecord],
        lookups: [(OpenClawQuestionCardModel, QuestionLookupResult)]) -> (complete: Bool, changed: Bool)
    {
        var changed = false
        for record in records {
            if let model = self.questionCards.first(where: { $0.id == record.id }) {
                changed = model.apply(record: record) || changed
            } else {
                self.questionCards.append(OpenClawQuestionCardModel(record: record))
                changed = true
            }
        }
        var complete = true
        for (model, result) in lookups {
            guard self.questionCards.contains(where: { $0 === model }) else { continue }
            switch result {
            case let .record(record):
                changed = model.apply(record: record) || changed
            case .notFound:
                // The terminal tombstone has aged out, so the question is no longer actionable,
                // but its answered/cancelled/expired outcome cannot be reconstructed.
                changed = model.markRecoveryUnavailable() || changed
            case .failed:
                complete = false
            }
        }
        self.syncQuestionExpirations()
        if changed {
            self.questionStateRevision &+= 1
            self.markTimelineChanged()
        }
        return (complete: complete, changed: changed)
    }

    private func clearPendingQuestionsForUnavailableList() {
        let previousCount = self.questionCards.count
        self.questionCards.removeAll {
            let status = $0.status()
            guard status == .pending || status == .submitting else { return false }
            $0.markRecoveryUnavailable()
            return true
        }
        self.syncQuestionExpirations()
        if self.questionCards.count != previousCount {
            self.questionStateRevision &+= 1
            self.markTimelineChanged()
        }
    }

    private func questionRefreshSnapshotIsCurrent(generation: UInt64, stateRevision: UInt64) -> Bool {
        guard !self.isQuestionAuthorityRetired else { return false }
        guard generation == self.questionRefreshGeneration else { return false }
        guard stateRevision == self.questionStateRevision else {
            // Local mutations invalidate the whole lookup snapshot and restart its bounded retry budget.
            self.scheduleQuestionRefreshRetry(generation: generation, retryIndex: 0)
            return false
        }
        return true
    }

    private nonisolated static func questionListIsUnavailable(_ error: GatewayResponseError) -> Bool {
        if error.missingScope == "operator.questions" { return true }
        return error.code == "INVALID_REQUEST" && error.message == "unknown method: question.list"
    }

    private func scheduleQuestionRefreshRetry(generation: UInt64, retryIndex: Int) {
        guard !self.isQuestionAuthorityRetired, generation == self.questionRefreshGeneration else { return }
        guard self.questionRefreshRetryDelaysMs.indices.contains(retryIndex) else {
            self.questionRefreshRetryTask = nil
            return
        }
        let delayMs = self.questionRefreshRetryDelaysMs[retryIndex]
        let stateRevision = self.questionStateRevision
        self.questionRefreshRetryTask?.cancel()
        self.questionRefreshRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard !Task.isCancelled, let self,
                  generation == self.questionRefreshGeneration
            else { return }
            // A mutation during backoff invalidates the reconciliation attempt, not the retry budget.
            let nextRetryIndex = stateRevision == self.questionStateRevision ? retryIndex + 1 : 0
            await self.refreshQuestions(generation: generation, retryIndex: nextRetryIndex)
        }
    }

    func upsertQuestion(_ record: QuestionRecord) {
        guard !self.isQuestionAuthorityRetired else { return }
        if let model = self.questionCards.first(where: { $0.id == record.id }) {
            guard model.apply(record: record) else { return }
        } else {
            self.questionCards.append(OpenClawQuestionCardModel(record: record))
        }
        self.questionStateRevision &+= 1
        self.syncQuestionExpirations()
        self.markTimelineChanged()
    }

    func resolveQuestionEvent(_ event: OpenClawQuestionResolvedEvent) {
        guard !self.isQuestionAuthorityRetired else { return }
        self.questionCards.first(where: { $0.id == event.id })?.apply(resolved: event)
        self.questionStateRevision &+= 1
        self.syncQuestionExpirations()
        self.markTimelineChanged()
    }

    func handleQuestionEvent(_ event: OpenClawChatTransportEvent) -> Task<Void, Never>? {
        switch event {
        case let .questionRequested(question): self.upsertQuestion(question)
        case let .questionResolved(resolved): self.resolveQuestionEvent(resolved)
        default: return nil
        }
        guard !self.isQuestionAuthorityRetired else { return nil }
        // Invalidate a list snapshot captured before this event, then fetch the
        // authoritative set so other pending cards from that snapshot are not lost.
        self.questionRefreshGeneration &+= 1
        self.questionRefreshRetryTask?.cancel()
        self.questionRefreshRetryTask = nil
        return Task { [weak self] in await self?.refreshQuestions() }
    }

    func submitQuestion(_ model: OpenClawQuestionCardModel) async {
        guard !self.isQuestionAuthorityRetired,
              self.questionCards.contains(where: { $0 === model }),
              let answers = model.beginSubmission()
        else { return }
        self.questionStateRevision &+= 1
        do {
            let resolvedAnswers = try await self.transport.resolveQuestion(
                id: model.id,
                answers: answers,
                secretStoreAllowedHosts: model.secretStoreAllowedHosts)
            guard !self.isQuestionAuthorityRetired else { return }
            // Only Gateway-normalized answers may outlive the request, including stored-secret markers.
            model.markAnsweredLocally(answers: resolvedAnswers)
            self.questionStateRevision &+= 1
            self.syncQuestionExpirations()
            self.markTimelineChanged()
        } catch {
            guard !self.isQuestionAuthorityRetired else { return }
            let responseError = error as? GatewayResponseError
            model.failSubmission(
                error.localizedDescription,
                preserveSecretDraft: responseError?.code == "INVALID_REQUEST" &&
                    responseError?.detailsReason == nil && responseError?.isAuthorizationFailure == false)
            self.questionStateRevision &+= 1
        }
    }

    func skipQuestion(_ model: OpenClawQuestionCardModel) async {
        guard !self.isQuestionAuthorityRetired,
              self.questionCards.contains(where: { $0 === model }),
              model.beginSkip()
        else { return }
        self.questionStateRevision &+= 1
        do {
            try await self.transport.cancelQuestion(id: model.id)
            guard !self.isQuestionAuthorityRetired else { return }
            model.markSkippedLocally()
            self.questionStateRevision &+= 1
            self.syncQuestionExpirations()
            self.markTimelineChanged()
        } catch {
            guard !self.isQuestionAuthorityRetired else { return }
            model.failSubmission(error.localizedDescription)
            self.questionStateRevision &+= 1
        }
    }

    func expireQuestionIfNeeded(
        _ model: OpenClawQuestionCardModel,
        at date: Date = Date())
    {
        guard !self.isQuestionAuthorityRetired,
              self.questionCards.first(where: { $0.id == model.id }) === model
        else { return }
        if model.observeLocalExpiry(at: date) {
            self.questionStateRevision &+= 1
            self.syncQuestionExpirations(at: date)
            self.markTimelineChanged()
            Task { [weak self] in await self?.refreshQuestions() }
        } else {
            self.syncQuestionExpirations(at: date)
        }
    }

    private func syncQuestionExpirations(at date: Date = Date()) {
        let modelsByID = Dictionary(uniqueKeysWithValues: self.questionCards.map { ($0.id, $0) })
        let cancelledIDs = self.questionExpiryTasks.keys.filter { modelsByID[$0] == nil }
        for id in cancelledIDs {
            self.questionExpiryTasks.removeValue(forKey: id)?.cancel()
            self.questionExpiryDeadlines.removeValue(forKey: id)
        }
        for model in self.questionCards {
            guard let delay = model.localExpiryDelay(at: date) else {
                self.questionExpiryTasks.removeValue(forKey: model.id)?.cancel()
                self.questionExpiryDeadlines.removeValue(forKey: model.id)
                continue
            }
            let deadline = date.addingTimeInterval(delay)
            if let scheduled = self.questionExpiryDeadlines[model.id],
               abs(scheduled.timeIntervalSince(deadline)) < 0.01
            {
                continue
            }
            self.questionExpiryTasks.removeValue(forKey: model.id)?.cancel()
            self.questionExpiryDeadlines[model.id] = deadline
            self.questionExpiryTasks[model.id] = Task { [weak self, weak model] in
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self, let model else { return }
                self.questionExpiryTasks.removeValue(forKey: model.id)
                self.questionExpiryDeadlines.removeValue(forKey: model.id)
                self.expireQuestionIfNeeded(model)
            }
        }
    }
}
