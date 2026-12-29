import SwiftUI

enum NavigationPalette {
    static let accent = Color.accentColor
    static let onAccent = Color("OnAccent")
    static let controlFill = Color(uiColor: .secondarySystemBackground)
    static let destination = Color("DestinationColor")
    static let ink = Color(red: 0.04, green: 0.13, blue: 0.17)
    static let guidanceAccent = Color(red: 0.46, green: 0.78, blue: 1.0)
    static let nightMapTint = Color(red: 0.035, green: 0.14, blue: 0.34)
}

struct MapControlLayout: ViewModifier {
    var large = false

    func body(content: Content) -> some View {
        content
            .font(large ? .title2.bold() : .body.weight(.semibold))
            .frame(width: large ? 60 : 46, height: large ? 60 : 46)
            .foregroundStyle(NavigationPalette.accent)
            .background(NavigationPalette.controlFill, in: RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
    }
}

struct AppSheet<Content: View>: View {
    let title: String
    let closeTitle: String
    let onClose: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        NavigationStack {
            content
                .background(Color(uiColor: .systemGroupedBackground))
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbarBackground(Color(uiColor: .systemBackground), for: .navigationBar)
                .toolbarBackground(.visible, for: .navigationBar)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(closeTitle, action: onClose).fontWeight(.semibold)
                    }
                }
        }
        .tint(NavigationPalette.accent)
    }
}

struct TrafficLegendLabel: LabelStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) {
            configuration.icon.foregroundStyle(color)
            configuration.title
        }
    }
}

struct MapBottomControlsLayout: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 23)
        content
            .frame(maxWidth: .infinity)
            .background(Color(uiColor: .systemBackground), in: shape)
            .overlay { shape.strokeBorder(Color(uiColor: .separator)) }
            .shadow(color: .black.opacity(0.14), radius: 11, y: 3)
            .padding(.horizontal, 10)
            .padding(.bottom, 5)
    }
}

struct FloatingRoutePanel: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 19, style: .continuous)
        content
            .frame(maxWidth: .infinity)
            .background(.thinMaterial, in: shape)
            .overlay { shape.strokeBorder(.primary.opacity(0.12)).allowsHitTesting(false) }
            .shadow(color: .black.opacity(0.14), radius: 8, y: 3)
    }
}

/// Keep the same speed, distance and ETA in both orientations. The right-hand
/// card stacks the units and ETA, while the portrait strip has one baseline.
struct NavigationTripReadout: View {
    let landscape: Bool
    let simulated: Bool
    let speedKPH: Int?
    let remainingMeters: Double?
    let remainingSeconds: Double?

    private var distance: String {
        guard let meters = remainingMeters else { return "等待行程进度" }
        if meters < 1_000 { return "\(Int(ceil(meters))) 米" }
        return "\((meters / 1_000).formatted(.number.precision(.fractionLength(1)))) 公里"
    }

    private static let clock = Date.VerbatimFormatStyle(
        format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)",
        timeZone: .autoupdatingCurrent, calendar: .autoupdatingCurrent
    )

    private var speed: some View {
        let value = speedKPH.map(String.init) ?? "—"
        let layout = landscape ? AnyLayout(VStackLayout(spacing: 0))
                               : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 3))
        return layout {
            if simulated && !landscape {
                Text("模拟").font(.caption2.bold()).foregroundStyle(.white.opacity(0.86))
            }
            Text(value)
                .font(.system(landscape ? .title : .headline, design: .rounded, weight: .bold))
            Text(simulated && landscape ? "模拟 km/h" : "km/h")
                .font(landscape ? .caption2.weight(.medium) : .subheadline.weight(.semibold))
                .foregroundStyle(.white.opacity(0.86))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(simulated ? "模拟车速" : "车速") \(value) 公里每小时")
        .accessibilityIdentifier("navigationSpeed")
    }

    private var estimate: some View {
        let layout = landscape ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                               : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
        return layout {
            Text(distance)
                .font(.system(landscape ? .headline : .body, design: .rounded, weight: .semibold))
                .frame(maxWidth: landscape ? nil : .infinity)
                .accessibilityIdentifier("navigationRemainingDistance")
            if let seconds = remainingSeconds, seconds > 0, remainingMeters != nil {
                let eta = Date.now.addingTimeInterval(seconds).formatted(Self.clock)
                Text("\(eta) 到达")
                    .font(.system(.subheadline, design: .rounded, weight: .semibold))
                    .foregroundStyle(Color(red: 0.50, green: 0.90, blue: 0.77))
                    .accessibilityLabel("预计 \(eta) 到达，剩余 \(Int(ceil(seconds / 60))) 分钟")
                    .accessibilityIdentifier("navigationArrivalTime")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("navigationTripEstimate")
    }

    var body: some View {
        HStack(alignment: landscape ? .center : .firstTextBaseline, spacing: 8) {
            speed
            if landscape { Spacer(minLength: 0) }
            estimate
        }
        .lineLimit(1)
        .monospacedDigit()
        .allowsTightening(true)
        .minimumScaleFactor(0.72)
    }
}

/// A sharp outer edge and an inward fade keep the center of the map clear.
struct NavigationMapWarning: View {
    let level: LiveRouteNavigation.MapWarning

    var body: some View {
        let colors: [Color] = level == .urgent
            ? [Color(red: 1, green: 0.26, blue: 0.1), .red, .orange]
            : [.yellow, .orange, Color(red: 1, green: 0.78, blue: 0.12)]
        let gradient = LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing)
        ZStack {
            Rectangle().strokeBorder(gradient, lineWidth: 12).blur(radius: 9)
            Rectangle().strokeBorder(gradient, lineWidth: level == .urgent ? 5 : 4)
        }
        .clipped()
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(level == .urgent ? "请注意当前导航提示" : "请提前准备")
        .accessibilityIdentifier("navigationMapWarning")
    }
}

struct NavigationManeuverCard<Instruction: View, Guidance: View>: View {
    let roadTitle: String?
    let showsTencentAttribution: Bool
    let driving: Bool
    @ViewBuilder let instruction: Instruction
    @ViewBuilder let guidance: Guidance
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: driving ? 16 : 21)
        VStack(alignment: .leading, spacing: driving ? 4 : 9) {
            instruction
            if let roadTitle {
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
                layout {
                    Label(roadTitle, systemImage: "signpost.right.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(driving && !typeSize.isAccessibilitySize ? 1 : nil)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier(showsTencentAttribution ? "tencentRoadLabel" : "localRoadLabel")
                    if showsTencentAttribution {
                        Text("腾讯地图")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .fixedSize()
                    }
                }
            }
            guidance
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, driving ? 12 : 15)
        .padding(.vertical, driving ? 8 : 12)
        .foregroundStyle(.primary)
        .tint(NavigationPalette.accent)
        .environment(\.colorScheme, driving ? .dark : colorScheme)
        .background {
            if driving || colorScheme == .dark {
                shape.fill(LinearGradient(colors: [
                    Color(red: 0.08, green: 0.17, blue: 0.31), NavigationPalette.ink
                ], startPoint: .topLeading, endPoint: .bottomTrailing))
                .opacity(driving ? 0.86 : 1)
            } else {
                shape.fill(.white)
            }
        }
        .overlay { shape.strokeBorder(driving ? Color.white.opacity(0.16) : Color(uiColor: .separator)) }
        .shadow(color: .black.opacity(0.18), radius: 12, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("maneuverCard")
    }
}

struct ManeuverInstruction: View {
    let meters: Double
    let direction: String
    let symbol: String
    let onDarkPanel: Bool
    var prefersSymbols = false
    var road: String? = nil
    @ScaledMetric(relativeTo: .largeTitle) private var numberSize = 39.0
    @ScaledMetric(relativeTo: .title) private var arrowSize = 34.0

    private var distance: String {
        if meters < 1_000 { return Int(ceil(meters)).formatted() }
        return (meters / 1_000).formatted(.number.precision(.fractionLength(0...1)))
    }

    private var unit: String { meters < 1_000 ? "米" : "公里" }

    private var distanceLabel: some View {
        HStack(alignment: .firstTextBaseline, spacing: 3) {
            Text(distance)
                .font(.system(size: onDarkPanel ? numberSize * 0.86 : numberSize,
                              weight: .bold, design: .rounded).monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(unit)
                .font(.body.weight(.semibold))
                .foregroundStyle(.secondary)
                .fixedSize()
        }
    }

    private var action: some View {
        Text(direction)
            .font(onDarkPanel ? .title2.bold() : .title3.weight(.semibold))
            .fixedSize(horizontal: false, vertical: true)
    }

    var body: some View {
        let accent = onDarkPanel ? NavigationPalette.guidanceAccent : NavigationPalette.accent
        let icon = onDarkPanel ? min(arrowSize * (prefersSymbols ? 1 : 0.8), 42) : min(arrowSize, 62)
        let side = onDarkPanel ? icon + 14 : min(icon + 24, 84)
        return HStack(spacing: onDarkPanel ? 9 : 14) {
            Image(systemName: symbol)
                .font(.system(size: icon, weight: .bold))
                .foregroundStyle(accent)
                .frame(width: side, height: side)
                .background(accent.opacity(prefersSymbols ? 0 : 0.13), in: RoundedRectangle(cornerRadius: onDarkPanel ? 11 : 14))
            VStack(alignment: .leading, spacing: 1) {
                if prefersSymbols && ["直行", "左转", "右转", "掉头", "偏左转", "偏右转", "靠左", "靠右"].contains(direction) {
                    distanceLabel
                } else {
                    instructionLabel
                }
                if let road, !road.isEmpty {
                    Text(road)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.9))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("前方 \(distance) \(unit)\(direction) \(road ?? "")")
        .accessibilityIdentifier("navigationInstruction")
    }

    private var instructionLabel: some View {
        ViewThatFits(in: .horizontal) {
            if onDarkPanel {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    distanceLabel
                    action
                }
                .fixedSize()
            }
            VStack(alignment: .leading, spacing: 0) {
                distanceLabel
                action
            }
        }
    }
}

enum NavigationRoadText {
    static func line(current: String, road: String) -> String {
        let from = current.trimmingCharacters(in: .whitespacesAndNewlines)
        let to = road.trimmingCharacters(in: .whitespacesAndNewlines)
        if from.isEmpty { return to }
        if to.isEmpty || to == from || to == "沿\(from)行驶" || to == "进入\(from)" {
            return "当前 · " + from
        }
        // Exit signs can already include the current road and the destination.
        if to.hasPrefix(from + " · ") { return to }
        let target = to.hasPrefix("进入") && to.count > 2 ? String(to.dropFirst(2)) : to
        return from + " → " + target
    }
}

struct NavigationRoadLine: View {
    let roads: String
    let signalMeters: Int?

    @ViewBuilder
    private var labels: some View {
        if !roads.isEmpty {
            Text(roads)
                .font(.body.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("navigationRoads")
        }
        if let signalMeters {
            Text("信号灯 \(signalMeters) 米")
                .font(.subheadline.monospacedDigit().weight(.medium))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("navigationSignal")
        }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { labels }.fixedSize()
            VStack(alignment: .leading, spacing: 2) { labels }
        }
    }
}

extension RouteTraffic.Level {
    var color: UIColor {
        switch self {
        case .smooth: UIColor(red: 0.05, green: 0.64, blue: 0.36, alpha: 1)
        case .slow: UIColor(red: 0.90, green: 0.51, blue: 0.04, alpha: 1)
        case .congested: UIColor(red: 0.87, green: 0.17, blue: 0.23, alpha: 1)
        case .severe: UIColor(red: 0.58, green: 0.12, blue: 0.37, alpha: 1)
        }
    }
}
