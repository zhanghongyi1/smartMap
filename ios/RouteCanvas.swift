import SwiftUI

struct RouteCanvas: View {
    let route: CustomRoute?
    let points: [RouteResult.ReviewPoint]
    let pose: RoutePose?
    var basemap: TencentRasterBasemap? = nil
    var headingUp = false
    var fence: [[CustomRoute.Point]] = []
    var extendsUnderSafeArea = false

    var body: some View {
        Canvas { context, size in
            let coordinates = route?.coordinates ?? pose.map { [$0.point] } ?? []
            let minLat = coordinates.map(\.latitude).min() ?? 0
            let maxLat = coordinates.map(\.latitude).max() ?? 0
            let minLng = coordinates.map(\.longitude).min() ?? 0
            let maxLng = coordinates.map(\.longitude).max() ?? 0
            let longitudeScale = max(0.01, cos((minLat + maxLat) * .pi / 360))
            let width = max(0.000001, (maxLng - minLng) * longitudeScale)
            let height = max(0.000001, maxLat - minLat)
            let scale = min(max(1, size.width - 64) / width, max(1, size.height - 64) / height)
            let vehicleAnchor = CGPoint(x: size.width / 2, y: size.height * 0.72)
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
                return CGPoint(x: size.width / 2 + (point.longitude - (minLng + maxLng) / 2) * longitudeScale * scale,
                        y: size.height / 2 - (point.latitude - (minLat + maxLat) / 2) * scale)
            }
            for edge in fence {
                var boundary = Path()
                boundary.addLines(edge.map(project))
                context.stroke(boundary, with: .color(.orange), style: StrokeStyle(lineWidth: 3, dash: [8, 5]))
            }
            let vertices = coordinates.map(project)
            var line = Path()
            line.addLines(vertices)
            context.stroke(line, with: .color(.white), style: StrokeStyle(lineWidth: 11, lineCap: .round, lineJoin: .round))
            context.stroke(line, with: .color(.blue), style: StrokeStyle(lineWidth: 7, lineCap: .round, lineJoin: .round))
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
                    arrowContext.stroke(arrow, with: .color(.white), style: StrokeStyle(lineWidth: 1.2, lineCap: .round))
                    remaining += 36
                }
                remaining -= length
            }
            for point in points {
                let position = project(.init(latitude: point.latitude, longitude: point.longitude))
                dot(context, at: position, radius: 3, color: point.markerColor)
            }
            if route != nil, let start = vertices.first, let end = vertices.last {
                context.draw(Text("起").font(.caption.bold()), at: CGPoint(x: start.x, y: start.y - 16))
                context.draw(Text("终").font(.caption.bold()), at: CGPoint(x: end.x, y: end.y - 16))
                dot(context, at: end, radius: 5, color: .red)
            }
            if let pose {
                if pose.from == pose.to {
                    dot(context, at: project(pose.point), radius: 8, color: .blue)
                } else {
                    let position = project(pose.point)
                    let from = project(pose.from), to = project(pose.to)
                    var vehicle = context
                    vehicle.translateBy(x: position.x, y: position.y)
                    vehicle.rotate(by: .radians(headingUp ? -.pi / 2 : atan2(to.y - from.y, to.x - from.x)))
                    var pointer = Path()
                    pointer.addLines([CGPoint(x: 10, y: 0), CGPoint(x: -7, y: -6),
                                      CGPoint(x: -4, y: 0), CGPoint(x: -7, y: 6)])
                    pointer.closeSubpath()
                    vehicle.fill(pointer, with: .color(.blue))
                    vehicle.stroke(pointer, with: .color(.white),
                                   style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
                }
            }
        }
        .background {
            if let basemap, !headingUp || pose == nil {
                Image(uiImage: basemap.image).resizable().accessibilityHidden(true)
            } else {
                Color(uiColor: .secondarySystemBackground)
            }
        }
        .ignoresSafeArea(.container, edges: extendsUnderSafeArea ? .all : [])
        .overlay(alignment: .topLeading) {
            if basemap == nil {
                Text(route != nil ? (headingUp ? "离线路线 · 车头朝上" : "离线路线 · 上北") : "底图暂不可用")
                    .font(.caption).foregroundStyle(.secondary).padding(10)
            } else if headingUp {
                Text("© 腾讯地图").font(.caption2).padding(4)
                    .background(.regularMaterial, in: Capsule()).padding(8)
            }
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
