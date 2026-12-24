import SwiftUI

/// The period menu in the navigation bar. It drives everything on the Usage tab.
struct NativeUsagePeriodMenu: View {
    @Binding var period: NativeUsageScreen.Period
    let editDates: () -> Void

    var body: some View {
        Menu {
            ForEach(NativeUsageScreen.Period.allCases) { option in
                Button {
                    if option == .custom { self.editDates() } else { self.period = option }
                } label: {
                    let title: LocalizedStringKey = option == .custom ? "Custom range…" : option.title
                    if option == self.period {
                        Label { Text(title).font(OpenClawType.body) } icon: { Image(systemName: "checkmark") }
                    } else {
                        Text(title).font(OpenClawType.body)
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(self.period.title).font(OpenClawType.subheadSemiBold)
                Image(systemName: "chevron.down").font(OpenClawType.captionSemiBold)
                    .foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .padding(.horizontal, 6)
            .foregroundStyle(.primary)
        }
        .menuOrder(.fixed)
        .menuIndicator(.hidden)
        .accessibilityIdentifier("Usage.Period")
    }
}

struct NativeUsageCustomDates: View {
    @Environment(\.dismiss) private var dismiss
    @State private var start: Date
    @State private var end: Date
    let apply: (ClosedRange<Date>) -> Void

    init(dates: ClosedRange<Date>, apply: @escaping (ClosedRange<Date>) -> Void) {
        self._start = State(initialValue: dates.lowerBound)
        self._end = State(initialValue: dates.upperBound)
        self.apply = apply
    }

    var body: some View {
        NavigationStack {
            Form {
                DatePicker(selection: self.$start, in: ...self.end, displayedComponents: .date) {
                    Text("Start date").font(OpenClawType.body)
                }
                DatePicker(
                    selection: self.$end,
                    in: self.start...max(self.start, Date.now),
                    displayedComponents: .date)
                {
                    Text("End date").font(OpenClawType.body)
                }
            }
            .navigationTitle(Text("Custom range"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { self.dismiss() } label: { Text("Cancel").font(OpenClawType.subhead) }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        self.apply(self.start...self.end)
                        self.dismiss()
                    } label: { Text("Apply").font(OpenClawType.subheadSemiBold) }
                }
            }
        }
        .tint(Color.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
