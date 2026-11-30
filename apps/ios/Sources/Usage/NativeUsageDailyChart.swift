import Charts
import SwiftUI

/// Usage per day. Each bar is split by provider, and a provider keeps one color across the screen.
struct NativeUsageDailyChart: View {
    let series: NativeUsageReport.DailySeries
    let isCost: Bool
    let names: NativeUsageNames
    @Binding var selectedDate: Date?
    @Environment(\.dynamicTypeSize) private var typeSize

    private struct Segment: Identifiable {
        let date: Date
        let index: Int
        let value: Double
        var id: String {
            String(self.date.timeIntervalSinceReferenceDate) + "-" + String(self.index)
        }
    }

    private var isLong: Bool {
        self.series.days.count > 60
    }

    var body: some View {
        let days = self.series.days
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: .now)
        let selected = self.selectedDate.flatMap { selection in
            days.first { calendar.isDate($0.date, inSameDayAs: selection) }?.date
        }
        let scale = Self.scale(days.map(\.total).max() ?? 0)
        VStack(alignment: .leading, spacing: 12) {
            if let first = days.first?.date, let last = days.last?.date,
               let end = calendar.date(byAdding: .day, value: 1, to: last)
            {
                let labeled = self.axisDates(days.map(\.date), today: today, end: end)
                Chart {
                    if self.isLong {
                        // Too many days for bars: one line of daily totals.
                        ForEach(days) { day in
                            LineMark(x: .value("Day", day.date), y: .value(self.isCost ? "Cost" : "Tokens", day.total))
                                .foregroundStyle(Color(uiColor: .systemGray))
                                .accessibilityLabel(day.date.formatted(date: .long, time: .omitted))
                                .accessibilityValue(self.value(day.total))
                        }
                    } else {
                        ForEach(self.segments(days)) { segment in
                            BarMark(
                                x: .value("Day", segment.date, unit: .day),
                                y: .value(self.isCost ? "Cost" : "Tokens", segment.value),
                                width: .ratio(0.56))
                                .foregroundStyle(self.color(segment.index)
                                    .opacity(selected == nil || selected == segment.date ? 1 : 0.38))
                                .accessibilityLabel(self.label(segment))
                                .accessibilityValue(self.value(segment.value))
                        }
                    }
                }
                .chartXScale(domain: first...end)
                .chartYScale(domain: 0...scale.max)
                .chartXAxis {
                    AxisMarks(values: labeled) { value in
                        if let date = value.as(Date.self) {
                            if date == end {
                                // Today's label ends at the bar's trailing edge, so it is never clipped.
                                AxisValueLabel(anchor: .topTrailing, collisionResolution: .disabled) {
                                    Text("Today").font(OpenClawType.caption2SemiBold).foregroundStyle(.primary)
                                }
                            } else {
                                AxisValueLabel(anchor: .top, collisionResolution: .disabled) {
                                    Text(verbatim: self.axisLabel(date, first: date == labeled.first))
                                        .font(OpenClawType.caption2)
                                }
                            }
                        }
                    }
                }
                .chartYAxis {
                    AxisMarks(position: .trailing, values: Array(stride(
                        from: 0,
                        through: scale.max,
                        by: scale.step)))
                    { value in
                        AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5, dash: [2, 3]))
                        if self.isCost {
                            AxisValueLabel {
                                if let amount = value.as(Double.self) {
                                    Text(amount.formatted(.currency(code: "USD")
                                            .precision(.fractionLength(amount == 0 ? 0 : Self
                                                    .decimals(scale.step)))))
                                        .font(OpenClawType.caption2)
                                }
                            }
                        } else {
                            AxisValueLabel(format: FloatingPointFormatStyle<Double>.number.notation(.compactName))
                                .font(OpenClawType.caption2)
                        }
                    }
                }
                .chartOverlay { proxy in
                    // A tap picks a day and a second tap on it lets it go. Selection follows taps only, so a
                    // scroll that starts on the chart never swaps the totals for one day's numbers.
                    GeometryReader { geometry in
                        Rectangle().fill(.clear).contentShape(Rectangle())
                            .onTapGesture { location in
                                self.select(at: location, proxy: proxy, geometry: geometry, current: selected)
                            }
                            .accessibilityHidden(true)
                    }
                }
                .chartLegend(.hidden)
                .frame(height: 168)
            }
            if !self.isLong, self.series.providers.count > 1 {
                self.legend
            }
        }
    }

    private func select(at location: CGPoint, proxy: ChartProxy, geometry: GeometryProxy, current: Date?) {
        guard let plot = proxy.plotFrame else { return }
        let frame = geometry[plot]
        let tapped: Date? = proxy.value(atX: location.x - frame.minX)
        let day = tapped.flatMap { date in
            self.series.days.first { Calendar.current.isDate($0.date, inSameDayAs: date) }?.date
        }
        self.selectedDate = day == current ? nil : day
    }

    private var legend: some View {
        // The legend wraps instead of truncating a provider's name.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 14) { self.legendItems }
            VStack(alignment: .leading, spacing: 4) { self.legendItems }
        }
        .font(OpenClawType.caption).foregroundStyle(.secondary)
    }

    private var legendItems: some View {
        ForEach(Array(self.series.providers.enumerated()), id: \.offset) { index, provider in
            HStack(spacing: 6) {
                Circle().fill(self.color(index)).frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(verbatim: self.name(provider)).lineLimit(1)
            }
        }
    }

    private func segments(_ days: [NativeUsageReport.DailyStack]) -> [Segment] {
        days.flatMap { day in
            day.values.enumerated().compactMap { index, value in
                value > 0 ? Segment(date: day.date, index: index, value: value) : nil
            }
        }
    }

    private func color(_ index: Int) -> Color {
        guard self.series.providers.indices.contains(index) else { return NativeUsageSeriesColor.neutral }
        return NativeUsageSeriesColor.provider(self.series.providers[index], names: self.names)
    }

    /// The month appears on the first label and again when it changes; the days between are just numbers.
    private func axisLabel(_ date: Date, first: Bool) -> String {
        let day = Calendar.current.component(.day, from: date)
        return first || day <= 7
            ? date.formatted(.dateTime.month(.abbreviated).day()) : date.formatted(.dateTime.day())
    }

    private func name(_ provider: String?) -> String {
        guard let provider else { return String(localized: "Other") }
        return provider.isEmpty ? String(localized: "Unknown") : self.names.provider(provider)
    }

    private func label(_ segment: Segment) -> Text {
        let day = segment.date.formatted(date: .long, time: .omitted)
        guard self.series.providers.indices.contains(segment.index) else { return Text(verbatim: day) }
        return Text(verbatim: day + ", " + self.name(self.series.providers[segment.index]))
    }

    private func value(_ amount: Double) -> Text {
        Text(verbatim: self.isCost ? NativeUsageAnalytics.dollars(amount) : Int(amount.rounded()).formatted())
    }

    /// Whole steps that leave the tallest bar near the top: at most three steps of 1, 2, 2.5 or 5 at its magnitude.
    nonisolated static func scale(_ peak: Double) -> (step: Double, max: Double) {
        guard peak > 0, peak.isFinite else { return (1, 1) }
        let magnitude = pow(10, log10(peak).rounded(.down))
        for factor in [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10] {
            let step = factor * magnitude
            if peak / step <= 3 { return (step, (peak / step).rounded(.up) * step) }
        }
        return (magnitude * 10, magnitude * 10)
    }

    /// The fewest decimals that print every step exactly: none for whole dollars, at least cents below that.
    nonisolated static func decimals(_ step: Double) -> Int {
        guard step > 0, step.isFinite, step < 1 else { return 0 }
        let exact = (2...6).first { digits in
            let scaled = step * pow(10, Double(digits))
            return abs(scaled - scaled.rounded()) < 1e-6
        }
        return exact ?? 6
    }

    /// A label on each Monday that is not crowding today, and one on today. A week labels every other day.
    /// A label starts at its bar's leading edge. `end`, the start of tomorrow, stands for today's label
    /// so it can align to the bar's trailing edge.
    private func axisDates(_ dates: [Date], today: Date, end: Date) -> [Date] {
        let calendar = Calendar.current
        guard dates.count <= 60 else {
            let step = max(1, dates.count / 4)
            return stride(from: 0, to: dates.count, by: step).map { dates[$0] }
        }
        let hasToday = dates.contains { calendar.isDate($0, inSameDayAs: today) }
        let large = self.typeSize >= .xLarge
        var marks = dates.enumerated().filter { index, date in
            if dates.count <= 10 { return index.isMultiple(of: large ? 3 : 2) }
            guard calendar.component(.weekday, from: date) == 2 else { return false }
            // Larger text fits every other Monday.
            return !large || calendar.component(.weekOfYear, from: date).isMultiple(of: 2)
        }.map(\.element)
        if hasToday {
            let gap = dates.count <= 10 ? 1 : large ? 8 : 3
            marks.removeAll { abs(calendar.dateComponents([.day], from: $0, to: today).day ?? 0) <= gap }
        }
        return hasToday ? marks + [end] : marks
    }
}

/// Colors for data series only. Everything else on the screen stays neutral.
/// No red, which the app keeps for Send, and no amber, which Plan limits uses for a low window.
enum NativeUsageSeriesColor {
    static let neutral = Color(uiColor: .systemGray2)

    private static let providers: [Color] = [
        Color(uiColor: .systemBlue), Color(uiColor: .systemTeal), Color(uiColor: .systemIndigo),
        Color(uiColor: .systemPurple), Color(uiColor: .systemCyan), Color(uiColor: .systemMint),
        Color(uiColor: .systemBrown),
    ]

    /// Input, cache read, output, cache write. Cache write is the smallest part, so it takes the neutral.
    static let tokenTypes: [Color] = [
        Color(uiColor: .systemBlue), Color(uiColor: .systemTeal), Color(uiColor: .systemIndigo), neutral,
    ]

    /// A provider's color follows its place in `providerOrder`. The remainder series is neutral.
    static func provider(_ key: String?, names: NativeUsageNames) -> Color {
        guard let key, let index = names.providerIndex(key) else { return self.neutral }
        return self.providers[index % self.providers.count]
    }
}
