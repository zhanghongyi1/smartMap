import SwiftUI

struct NavigationMapMarker: Equatable {
    let point: CustomRoute.Point
    let title: String
    let symbol: String?
    var pointID: String? = nil
}

struct RouteCanvas: View {
    @Environment(\.colorScheme) private var colorScheme
    let route: CustomRoute?
    let pose: RoutePose?
    var basemap: TencentRasterBasemap? = nil
    var headingUp = false
    var fence: [[CustomRoute.Point]] = []
    var extendsUnderSafeArea = false
    var cameraInsets = UIEdgeInsets.zero
    var guidanceMarkers: [NavigationMapMarker] = []
    var cameraMarkers: [NavigationMapMarker] = []
    var traffic: RouteTraffic?

    var body: some View {
        Canvas { context, size in
            let coordinates = traffic?.path ?? route?.coordinates ?? pose.map { [$0.point] } ?? [
                .init(latitude: 40.06, longitude: 116.31)
            ]
            let minLat = coordinates.map(\.latitude).min() ?? 0
            let maxLat = coordinates.map(\.latitude).max() ?? 0
            let minLng = coordinates.map(\.longitude).min() ?? 0
            let maxLng = coordinates.map(\.longitude).max() ?? 0
            let longitudeScale = max(0.01, cos((minLat + maxLat) * .pi / 360))
            let minimumSpan = route == nil ? 0.06 : 0.000001
            let width = max(minimumSpan, (maxLng - minLng) * longitudeScale)
            let height = max(minimumSpan, maxLat - minLat)
            let cameraRect = CGRect(origin: .zero, size: size).inset(by: cameraInsets)
            let scale = min(max(1, cameraRect.width - 70) / width, max(1, cameraRect.height - 84) / height)
            let vehicleAnchor = CGPoint(x: cameraRect.midX, y: cameraRect.minY + cameraRect.height * 0.72)
            let mapOrigin = pose.map { TencentRasterBasemap.mercator($0.point) }
            let rotation = -(pose?.bearing ?? 0)
            let worldPixels = TencentRasterBasemap.drivingWorldPixels

            if headingUp, let mapOrigin, let basemap {
                var mapContext = context
                mapContext.translateBy(x: vehicleAnchor.x, y: vehicleAnchor.y)
                mapContext.rotate(by: .radians(rotation))
                let imageScale = worldPixels / basemap.worldPixels
                let width = basemap.requestSize.width * imageScale
                let height = basemap.requestSize.height * imageScale
                let bounds = CGRect(x: (basemap.center.x - mapOrigin.x) * worldPixels - width / 2,
                                    y: (basemap.center.y - mapOrigin.y) * worldPixels - height / 2,
                                    width: width, height: height)
                mapContext.draw(Image(uiImage: basemap.image), in: bounds)
                if colorScheme == .dark {
                    mapContext.fill(Path(bounds), with: .color(NavigationPalette.nightMapTint.opacity(0.7)))
                }
            }
            func project(_ point: CustomRoute.Point) -> CGPoint {
                if headingUp, let mapOrigin {
                    let position = TencentRasterBasemap.mercator(point)
                    let x = (position.x - mapOrigin.x) * worldPixels
                    let y = (position.y - mapOrigin.y) * worldPixels
                    return CGPoint(x: vehicleAnchor.x + x * cos(rotation) - y * sin(rotation),
                                   y: vehicleAnchor.y + x * sin(rotation) + y * cos(rotation))
                }
                if let basemap { return basemap.project(point, into: size) }
                return CGPoint(x: cameraRect.midX + (point.longitude - (minLng + maxLng) / 2) * longitudeScale * scale,
                        y: cameraRect.midY - (point.latitude - (minLat + maxLat) / 2) * scale)
            }
            for edge in fence {
                var boundary = Path()
                boundary.addLines(edge.map(project))
                context.stroke(boundary, with: .color(.orange), style: StrokeStyle(lineWidth: 3, dash: [8, 5]))
            }
            let vertices = coordinates.map(project)
            var line = Path()
            line.addLines(vertices)
            context.stroke(line, with: .color(NavigationPalette.onAccent.opacity(0.25)),
                           style: StrokeStyle(lineWidth: 11, lineCap: .round, lineJoin: .round))
            let routeStroke = StrokeStyle(lineWidth: 7, lineCap: .round, lineJoin: .round)
            if let traffic, traffic.levels.count == vertices.count - 1 {
                var start = 0
                while start < traffic.levels.count {
                    let level = traffic.levels[start]
                    var end = start + 1
                    while end < traffic.levels.count, traffic.levels[end] == level { end += 1 }
                    var segment = Path()
                    segment.addLines(Array(vertices[start...end]))
                    let color = level.map { Color(uiColor: $0.color) } ?? NavigationPalette.accent
                    context.stroke(segment, with: .color(color.opacity(0.65)),
                                   style: StrokeStyle(lineWidth: 7, lineJoin: .round))
                    start = end
                }
            } else {
                context.stroke(line, with: .color(NavigationPalette.accent.opacity(0.65)), style: routeStroke)
            }
            var remaining = 25.0
            for (a, b) in zip(vertices, vertices.dropFirst()) {
                let length = hypot(b.x - a.x, b.y - a.y)
                if length == 0 { continue }
                let angle = atan2(b.y - a.y, b.x - a.x)
                while remaining <= length {
                    let fraction = remaining / length
                    var arrowContext = context
                    arrowContext.translateBy(x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction)
                    arrowContext.rotate(by: .radians(angle))
                    var arrow = Path()
                    arrow.addLines([CGPoint(x: -2, y: -2), CGPoint(x: 1, y: 0), CGPoint(x: -2, y: 2)])
                    arrowContext.stroke(arrow, with: .color(NavigationPalette.onAccent.opacity(0.8)),
                                        style: StrokeStyle(lineWidth: 1.2, lineCap: .round))
                    remaining += 36
                }
                remaining -= length
            }
            if route != nil, let start = vertices.first, let end = vertices.last {
                context.draw(Text("起").font(.caption.bold()), at: CGPoint(x: start.x, y: start.y - 16))
                context.draw(Text("终").font(.caption.bold()), at: CGPoint(x: end.x, y: end.y - 16))
                dot(context, at: end, radius: 5, color: NavigationPalette.destination)
            }
            var drawnMarkers: [CGPoint] = []
            let visible = CGRect(origin: .zero, size: size).insetBy(dx: -14, dy: -14)
            var occupiedCameraCells = Set<SIMD2<Int>>()
            for marker in cameraMarkers {
                let center = project(marker.point)
                guard visible.contains(center) else { continue }
                let cell = SIMD2(Int(floor(center.x / 18)), Int(floor(center.y / 18)))
                guard occupiedCameraCells.insert(cell).inserted else { continue }
                dot(context, at: center, radius: 8, color: .white)
                dot(context, at: center, radius: 7, color: .indigo)
                context.draw(Text(Image(systemName: "camera.fill")).font(.system(size: 8, weight: .bold))
                    .foregroundColor(.white), at: center)
            }
            for marker in guidanceMarkers {
                let center = project(marker.point)
                guard visible.contains(center),
                      (marker.symbol == "camera.fill" || marker.symbol == "exclamationmark.triangle.fill" ||
                       !drawnMarkers.contains(where: { hypot($0.x - center.x, $0.y - center.y) < 25 })) else { continue }
                drawnMarkers.append(center)
                if marker.symbol == "camera.fill" || marker.symbol == "exclamationmark.triangle.fill",
                   let symbol = marker.symbol {
                    dot(context, at: center, radius: 10, color: .white)
                    dot(context, at: center, radius: 9, color: symbol == "camera.fill" ? .indigo : .red)
                    context.draw(Text(Image(systemName: symbol)).font(.system(size: 10, weight: .bold))
                        .foregroundColor(.white), at: center)
                } else if let symbol = marker.symbol {
                    dot(context, at: center, radius: 13, color: Color(red: 0.06, green: 0.16, blue: 0.30))
                    context.draw(Text(Image(systemName: symbol)).font(.system(size: 13, weight: .bold))
                        .foregroundColor(.white), at: center)
                } else {
                    dot(context, at: center, radius: 12, color: .black)
                    for (index, color) in [Color.red, .yellow, .green].enumerated() {
                        dot(context, at: CGPoint(x: center.x, y: center.y + CGFloat(index - 1) * 5),
                            radius: 1.5, color: color)
                    }
                }
            }
            if let pose {
                if pose.bearing == nil {
                    dot(context, at: project(pose.point), radius: 8, color: NavigationPalette.accent)
                } else {
                    let position = project(pose.point)
                    let from = project(pose.from), to = project(pose.to)
                    var vehicle = context
                    vehicle.translateBy(x: position.x, y: position.y)
                    vehicle.rotate(by: .radians(atan2(to.y - from.y, to.x - from.x)))
                    var pointer = Path()
                    pointer.addLines([CGPoint(x: 10, y: 0), CGPoint(x: -7, y: -6),
                                      CGPoint(x: -4, y: 0), CGPoint(x: -7, y: 6)])
                    pointer.closeSubpath()
                    vehicle.fill(pointer, with: .color(NavigationPalette.accent.opacity(0.65)))
                    vehicle.stroke(pointer, with: .color(.white),
                                   style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
                }
            }
        }
        .background {
            if let basemap, !headingUp || pose == nil {
                Image(uiImage: basemap.image)
                    .resizable()
                    .overlay { NavigationPalette.nightMapTint.opacity(colorScheme == .dark ? 0.7 : 0) }
                    .accessibilityHidden(true)
            } else {
                Color(uiColor: .secondarySystemBackground)
            }
        }
        .ignoresSafeArea(.container, edges: extendsUnderSafeArea ? .all : [])
        .overlay(alignment: .topLeading) {
            Group {
                if basemap == nil {
                    Text(route != nil ? (headingUp ? "离线路线 · 车头朝上" : "离线路线 · 上北") : "底图暂不可用")
                        .font(.caption).foregroundStyle(.secondary).padding(10)
                } else if headingUp || cameraInsets.bottom > 0 {
                    Text("© 腾讯地图").font(.caption2).padding(4)
                        .background(.regularMaterial, in: Capsule()).padding(8)
                }
            }
            .padding(.top, cameraInsets.top)
            .padding(.leading, cameraInsets.left)
        }
        .accessibilityLabel(basemap == nil ? "路线示意图" : "腾讯底图与路线")
    }

    private func dot(_ context: GraphicsContext, at point: CGPoint, radius: Double, color: Color) {
        let path = Path(ellipseIn: CGRect(x: point.x - radius, y: point.y - radius,
                                       width: radius * 2, height: radius * 2))
        context.fill(path, with: .color(color))
        context.stroke(path, with: .color(.white), lineWidth: 1.5)
    }
}
