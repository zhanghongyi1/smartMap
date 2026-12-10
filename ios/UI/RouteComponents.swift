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

struct LaneMergeArrow: Shape {
    let left: Bool

    func path(in rect: CGRect) -> Path {
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + (left ? x : 1 - x) * rect.width,
                    y: rect.minY + y * rect.height)
        }

        var path = Path()
        path.move(to: point(0.38, 0.92))
        path.addLine(to: point(0.38, 0.10))
        path.move(to: point(0.12, 0.33))
        path.addLine(to: point(0.38, 0.10))
        path.addLine(to: point(0.64, 0.33))
        path.move(to: point(0.87, 0.92))
        path.addCurve(to: point(0.38, 0.44), control1: point(0.87, 0.64), control2: point(0.38, 0.66))
        return path
    }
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

struct NavigationManeuverCard<Instruction: View, Guidance: View>: View {
    let roadTitle: String?
    let showsTencentAttribution: Bool
    let driving: Bool
    @ViewBuilder let instruction: Instruction
    @ViewBuilder let guidance: Guidance
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .title) private var instructionHeight = 65.0

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 21)
        VStack(alignment: .leading, spacing: 9) {
            instruction
                .frame(minHeight: driving && !typeSize.isAccessibilitySize ? instructionHeight : nil,
                       alignment: .leading)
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
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .foregroundStyle(.primary)
        .tint(NavigationPalette.accent)
        .environment(\.colorScheme, driving ? .dark : colorScheme)
        .background {
            if driving || colorScheme == .dark {
                shape.fill(LinearGradient(colors: [
                    Color(red: 0.08, green: 0.17, blue: 0.31), NavigationPalette.ink
                ], startPoint: .topLeading, endPoint: .bottomTrailing))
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
    @ScaledMetric(relativeTo: .largeTitle) private var numberSize = 39.0
    @ScaledMetric(relativeTo: .title) private var arrowSize = 34.0

    private var distance: String {
        if meters < 1_000 { return Int(ceil(meters)).formatted() }
        return (meters / 1_000).formatted(.number.precision(.fractionLength(0...1)))
    }

    private var unit: String { meters < 1_000 ? "米" : "公里" }

    var body: some View {
        let accent = onDarkPanel ? NavigationPalette.guidanceAccent : NavigationPalette.accent
        return HStack(alignment: .center, spacing: 14) {
            Image(systemName: symbol)
                .font(.system(size: min(arrowSize, 62), weight: .bold))
                .foregroundStyle(accent)
                .frame(width: min(arrowSize + 24, 84), height: min(arrowSize + 24, 84))
                .background(accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 14))
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(distance)
                        .font(.system(size: onDarkPanel ? numberSize * 1.28 : numberSize, weight: .bold, design: .rounded).monospacedDigit())
                        .lineLimit(1)
                        .minimumScaleFactor(0.65)
                    Text(unit)
                        .font(onDarkPanel ? .title3.bold() : .body.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .fixedSize()
                }
                Text(direction)
                    .font(onDarkPanel ? .title2.bold() : .title3.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("前方 \(distance) \(unit)\(direction)")
        .accessibilityIdentifier("navigationInstruction")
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
