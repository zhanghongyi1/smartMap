import SwiftUI

private struct LaneMergeArrow: Shape {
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

/// Left-to-right order always follows the driver's approach, even in an RTL interface.
struct NavigationLaneCard: View {
    let guide: RouteResult.LaneGuidance
    var showsDistance = true
    var prefersSymbols = false

    private let asphalt = Color(red: 0.12, green: 0.19, blue: 0.24)
    private let highlight = Color(red: 0.09, green: 0.51, blue: 0.35)
    @ScaledMetric(relativeTo: .subheadline) private var stripHeight: CGFloat = 49

    var body: some View {
        VStack(spacing: 0) {
            GeometryReader { proxy in
                let width = proxy.size.width / CGFloat(guide.lanes.count)
                HStack(spacing: 0) {
                    ForEach(guide.lanes.indices, id: \.self) { index in
                        laneCell(index: index, width: width)
                            .overlay(alignment: .leading) {
                                if index > 0 && !prefersSymbols {
                                    Path { path in
                                        path.move(to: CGPoint(x: 0, y: 0))
                                        path.addLine(to: CGPoint(x: 0, y: proxy.size.height))
                                    }
                                    .stroke(.white.opacity(0.72), style: StrokeStyle(lineWidth: 1.4, dash: [8, 5]))
                                    .frame(width: 1)
                                    .accessibilityHidden(true)
                                }
                            }
                    }
                }
            }
            .frame(height: guide.hasMarkings ? min(68, stripHeight) : min(36, stripHeight * 0.56))
            .padding(4)
            .environment(\.layoutDirection, .leftToRight)

            // Keep the distinction between a lane count and a verified lane recommendation.
            let showCaption = !prefersSymbols || guide.recommended.isEmpty
            if showCaption || (showsDistance && guide.meters != nil) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if showCaption {
                        Text(guide.recommendation)
                            .font(.subheadline.bold())
                            .foregroundStyle(guide.recommended.isEmpty ? Color.white : Color(red: 0.49, green: 0.95, blue: 0.68))
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                            .accessibilityIdentifier("recommendedLaneNumbers")
                    }
                    if showsDistance, let meters = guide.meters {
                        if showCaption { Spacer(minLength: 0) }
                        Text("前方 \(meters) 米")
                            .font(.footnote.monospacedDigit().weight(.semibold))
                            .fixedSize(horizontal: true, vertical: false)
                            .accessibilityIdentifier("laneJunctionDistance")
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 13)
                .padding(.vertical, 4)
                .background(Color.black.opacity(0.22))
            }
        }
        .frame(maxWidth: .infinity)
        .foregroundStyle(.white)
        .background(asphalt.opacity(0.95))
        .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        .shadow(color: .black.opacity(0.22), radius: 6, y: 3)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(guide.meters == nil ? "当前路段车道数" : "前方路口车道引导")
        .accessibilityIdentifier("laneGuidance")
    }

    private func laneCell(index: Int, width: CGFloat) -> some View {
        let lane = guide.lanes[index]
        let number = index + 1
        let selected = guide.recommended.contains(number)
        let directions = lane.directions.isEmpty ? "无转向标记" : lane.directions.joined(separator: "、")
        return VStack(spacing: 2) {
            if guide.hasMarkings {
                HStack(spacing: 1) {
                    if lane.directions.isEmpty {
                        Image(systemName: "minus").font(.headline)
                    } else {
                        ForEach(lane.directions.indices, id: \.self) { i in
                            arrow(lane.directions[i])
                                .aspectRatio(1, contentMode: .fit)
                                .frame(maxWidth: 29)
                        }
                    }
                }
                .frame(height: min(34, stripHeight * 0.54))
            }
            Text(!prefersSymbols && width >= 60 ? "第\(number)车道" : "\(number)")
                .font((guide.hasMarkings ? Font.caption : .subheadline).bold().monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.68)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(selected ? highlight : Color.white.opacity(prefersSymbols ? 0.09 : 0),
                    in: RoundedRectangle(cornerRadius: 7))
        .padding(.horizontal, prefersSymbols ? 2 : 3)
        .frame(width: width)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("左起第 \(number) 车道，\(directions)" + (selected ? "，推荐" : ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("laneNumber\(number)")
    }

    @ViewBuilder
    private func arrow(_ direction: String) -> some View {
        switch direction {
        case "直行", "左转", "右转":
            LaneTurnArrow(direction: direction)
                .stroke(style: StrokeStyle(lineWidth: 3.2, lineCap: .round, lineJoin: .round))
        case "向左并道", "向右并道":
            LaneMergeArrow(left: direction == "向左并道")
                .stroke(style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
        case "下个路口右转":
            VStack(spacing: 0) {
                Image(systemName: "arrow.turn.up.right").resizable().scaledToFit()
                Text("2").font(.system(size: 9, weight: .bold))
            }
        default:
            let symbol = switch direction {
            case "掉头": "arrow.uturn.down"
            case "偏左转": "arrow.up.left"
            case "偏右转": "arrow.up.right"
            case "左后转": "arrow.down.left"
            case "右后转": "arrow.down.right"
            case "向左移": "arrow.left"
            case "向右移": "arrow.right"
            default: "questionmark"
            }
            Image(systemName: symbol).resizable().scaledToFit()
        }
    }
}

private struct LaneTurnArrow: Shape {
    let direction: String

    func path(in rect: CGRect) -> Path {
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + (direction == "右转" ? 1 - x : x) * rect.width,
                    y: rect.minY + y * rect.height)
        }
        var path = Path()
        if direction == "直行" {
            path.move(to: point(0.5, 0.92))
            path.addLine(to: point(0.5, 0.08))
            path.move(to: point(0.18, 0.40))
            path.addLine(to: point(0.5, 0.08))
            path.addLine(to: point(0.82, 0.40))
        } else {
            path.move(to: point(0.76, 0.92))
            path.addLine(to: point(0.76, 0.68))
            path.addQuadCurve(to: point(0.40, 0.32), control: point(0.76, 0.32))
            path.addLine(to: point(0.13, 0.32))
            path.move(to: point(0.37, 0.08))
            path.addLine(to: point(0.13, 0.32))
            path.addLine(to: point(0.37, 0.56))
        }
        return path
    }
}

#if DEBUG
struct NavigationLaneCardPreview: PreviewProvider {
    static var previews: some View {
        if let guide = RouteResult.LaneGuidance(lanes: [
            .init(directions: ["左转"], selected: false),
            .init(directions: ["直行"], selected: false),
            .init(directions: ["直行"], selected: true),
            .init(directions: ["右转"], selected: false)
        ], remaining: 180) {
            NavigationLaneCard(guide: guide)
                .padding()
                .previewLayout(.sizeThatFits)
        }
    }
}
#endif
