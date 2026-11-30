import SwiftUI

/// The Plan limits tab: one group per provider and one row per window, in the order the Gateway sends them.
/// Every row has the same weight. A window that is running low changes only its own color.
struct NativeUsagePlanLimits: View {
    let plans: NativeUsagePlans?
    let failed: Bool
    let refreshing: Bool
    let retry: () -> Void
    /// Every row shares the height of a window row, so a balance line sits level with its neighbors.
    @ScaledMetric(relativeTo: .body) private var rowHeight: CGFloat = 54

    var body: some View {
        if let plans, !plans.providers.isEmpty {
            ForEach(Array(plans.providers.enumerated()), id: \.offset) { _, provider in
                Section {
                    ForEach(Array(provider.windows.enumerated()), id: \.offset) { _, window in
                        NativeUsageLimitRow(window: window).frame(minHeight: self.rowHeight)
                    }
                    ForEach(Array((provider.billing ?? []).enumerated()), id: \.offset) { _, entry in
                        if let value = entry.value {
                            LabeledContent {
                                Text(verbatim: value).font(OpenClawType.headlineBold).monospacedDigit()
                                    .foregroundStyle(.primary)
                            } label: {
                                if let label = entry.label {
                                    Text(verbatim: label).font(OpenClawType.body)
                                } else {
                                    switch entry.type {
                                    case "balance": Text("Balance").font(OpenClawType.body)
                                    case "spend": Text("Spend").font(OpenClawType.body)
                                    default: Text("Budget").font(OpenClawType.body)
                                    }
                                }
                            }
                            .frame(minHeight: self.rowHeight)
                        }
                    }
                } header: {
                    HStack(spacing: 10) {
                        NativeUsageProviderMark(provider: provider.provider ?? provider.displayName, size: 15)
                            .foregroundStyle(Color(uiColor: .label))
                            .frame(width: 28, height: 28)
                            .background(Color(uiColor: .secondarySystemGroupedBackground), in: Circle())
                            .overlay { Circle().strokeBorder(Color(uiColor: .separator), lineWidth: 0.5) }
                        Text(verbatim: provider.displayName).font(OpenClawType.headline)
                            .foregroundStyle(Color(uiColor: .label))
                        if let plan = provider.plan {
                            Text(verbatim: plan).font(OpenClawType.subhead).foregroundStyle(.secondary)
                        }
                    }
                    .textCase(nil)
                    .padding(.bottom, 4)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                } footer: {
                    // The provider's own summary and error stay available as quiet lines under its rows.
                    VStack(alignment: .leading, spacing: 2) {
                        if let summary = provider.summary {
                            Text(verbatim: summary).font(OpenClawType.footnote).foregroundStyle(.secondary)
                        }
                        if let error = provider.error {
                            Text(verbatim: error).font(OpenClawType.footnote).foregroundStyle(OpenClawBrand.warn)
                        }
                    }
                }
            }
            if self.failed || self.refreshing {
                Text(self.failed ? "Couldn’t load plan limits." : "Updating plan limits…")
                    .font(OpenClawType.footnote).foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
        } else if self.failed {
            Section {
                Text("Couldn’t load plan limits.").font(OpenClawType.headline)
                Button { self.retry() } label: { Text("Try again").font(OpenClawType.body) }
            }
        } else if self.plans == nil || self.refreshing {
            ProgressView { Text("Loading plan limits…").font(OpenClawType.subhead) }
                .frame(maxWidth: .infinity).listRowBackground(Color.clear)
        } else {
            ContentUnavailableView {
                Label { Text("No plan limits").font(OpenClawType.title3) }
                    icon: { Image(systemName: "gauge.with.needle") }
            } description: {
                Text("Providers that report limits or balances appear here.").font(OpenClawType.body)
            }
            .listRowBackground(Color.clear)
        }
    }
}

/// One window: its name, what is left, when it resets, and a thin bar of what is left.
private struct NativeUsageLimitRow: View {
    let window: NativeUsagePlans.Window

    var body: some View {
        let name = [self.window.groupLabel, self.window.label].compactMap(\.self).joined(separator: " · ")
        let tone = self.window.isLow ? OpenClawBrand.warn : Color.primary
        let reset = self.window.resetDescription()
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(verbatim: name).font(OpenClawType.body).lineLimit(1)
                Spacer(minLength: 0)
                Text(self.left).foregroundStyle(tone).monospacedDigit().layoutPriority(1)
            }
            if let reset {
                Text(verbatim: reset).font(OpenClawType.footnote).foregroundStyle(.secondary)
                    .monospacedDigit().padding(.top, 2)
            }
            Capsule().fill(Color(uiColor: .tertiarySystemFill))
                .overlay(alignment: .leading) {
                    GeometryReader { proxy in
                        Capsule()
                            .fill(self.window.isLow ? OpenClawBrand.warn : Color(uiColor: .systemGray))
                            .frame(width: proxy.size.width * self.window.remaining)
                    }
                }
                .frame(height: 3).padding(.top, 9).accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }

    /// `76% left`, with the number carrying the weight. A used-up window says so instead of `0% left`.
    private var left: AttributedString {
        guard self.window.remaining > 0 else {
            var text = AttributedString(String(localized: "Limit reached"))
            text.font = OpenClawType.subheadSemiBold
            return text
        }
        let amount = self.window.remaining.formatted(.percent.precision(.fractionLength(0)))
        var text = AttributedString(String(format: String(localized: "%@ left"), amount))
        text.font = OpenClawType.subhead
        if let range = text.range(of: amount) {
            text[range].font = OpenClawType.headlineBold
        }
        return text
    }
}
