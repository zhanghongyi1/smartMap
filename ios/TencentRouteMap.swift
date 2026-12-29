import SwiftUI

@MainActor
final class TencentMapSession: ObservableObject {
    enum Status: Equatable { case loading, delayed, ready, failed(String) }

    @Published private(set) var status: Status = .loading
    @Published private(set) var generation = 0
    @Published private(set) var canMount = false
    private var map: TencentNativeMap?
    private var nativeKey: String?
    fileprivate var fence: [[CustomRoute.Point]]?
    fileprivate var path: [CustomRoute.Point]?
    fileprivate var routeGeometry: [CustomRoute.Point]?
    fileprivate var trafficLevels: [RouteTraffic.Level?]?
    fileprivate var guidanceMarkers: [NavigationMapMarker]?
    fileprivate var cameraMarkers: [NavigationMapMarker]?

    func acquire(key: String) -> TencentNativeMap {
        if let map, nativeKey == key { return map }
        clearRenderedOverlays()
        let map = TencentNativeMap()
        self.map = map
        nativeKey = key
        map.onReady = { [weak self, weak map] in
            DispatchQueue.main.async {
                guard let self, let map, self.map === map, self.canRender else { return }
                self.status = .ready
            }
        }
        map.onFailure = { [weak self, weak map] message in
            DispatchQueue.main.async {
                guard let self, let map, self.map === map else { return }
                self.status = .failed(message)
            }
        }
        map.configure(key)
        return map
    }

    func reset() {
        map = nil
        nativeKey = nil
        clearRenderedOverlays()
        status = .loading
        generation += 1
    }

    func enableMounting() {
        canMount = true
    }

    fileprivate func owns(_ map: TencentNativeMap) -> Bool {
        self.map === map
    }

    private func clearRenderedOverlays() {
        fence = nil
        path = nil
        routeGeometry = nil
        trafficLevels = nil
        guidanceMarkers = nil
        cameraMarkers = nil
    }

    func expire(generation: Int) {
        if self.generation == generation, status == .loading { status = .delayed }
    }

    var canRender: Bool {
        if case .failed = status { return false }
        return true
    }
}

struct TencentRoutePreview: View {
    @Environment(\.colorScheme) private var colorScheme
    let route: CustomRoute?
    let pose: RoutePose?
    let key: String
    let nativeKey: String
    @ObservedObject var session: TencentMapSession
    let followsLocation: Bool
    var headingUp = false
    var showsTraffic = false
    var recenterToken = 0
    var extendsUnderSafeArea = false
    var cameraInsets = UIEdgeInsets.zero
    var guidanceMarkers: [NavigationMapMarker] = []
    var cameraMarkers: [NavigationMapMarker] = []
    var traffic: RouteTraffic?
    var showsFenceWarning = true
    var onPick: ((CustomRoute.Point) -> Void)?
    var onReviewPoint: ((String) -> Void)?
    var onCameraGesture: (() -> Void)?
    var onMapTap: (() -> Void)?

    @ObservedObject private var roadFence = RoadFenceStore.shared
    @AppStorage("smartmap.tencentMapConsent") private var consent = false
    @State private var askingConsent = false
    @State private var rasterAttempt = 0
    @State private var raster: TencentRasterBasemap?
    @State private var rasterFocus: CustomRoute.Point?
    @State private var rasterFailed = false
    @State private var lastRasterRefresh = Date.distantPast
    @State private var rasterLoading: RasterRequest?
    private var nativeReady: Bool { consent && session.status == .ready }

    private struct RasterRequest: Equatable {
        let attempt: Int
        let focus: CustomRoute.Point?
        let headingUp: Bool
        let nativeReady: Bool
        let viewport: CGSize
        let cameraInsets: UIEdgeInsets
    }

    var body: some View {
        GeometryReader { geometry in
            // Driving tiles are square. Only the north-up preview depends on the viewport aspect ratio.
            let viewport = headingUp ? CGSize(width: 1024, height: 1024) : geometry.size
            let request = RasterRequest(attempt: rasterAttempt, focus: rasterFocus, headingUp: headingUp,
                                        nativeReady: nativeReady, viewport: nativeReady ? .zero : viewport,
                                        cameraInsets: headingUp || nativeReady ? .zero : cameraInsets)
            ZStack(alignment: .topTrailing) {
                let fence = roadFence.geometry?.edges ?? []
                if !nativeReady {
                    RouteCanvas(route: route, pose: pose, basemap: raster, headingUp: headingUp, fence: fence,
                                extendsUnderSafeArea: extendsUnderSafeArea, cameraInsets: cameraInsets,
                                guidanceMarkers: guidanceMarkers, cameraMarkers: cameraMarkers, traffic: traffic)
                        .allowsHitTesting(false)
                        .overlay {
                            if let onMapTap {
                                Color.clear.contentShape(Rectangle()).onTapGesture(perform: onMapTap)
                            }
                        }
                        .zIndex(raster == nil ? 0 : 1)
                }
                if consent && session.canMount && session.canRender {
                    TencentMapSurface(route: route, pose: pose, key: nativeKey, session: session,
                                    followsLocation: followsLocation, headingUp: headingUp, showsTraffic: showsTraffic,
                                    recenterToken: recenterToken, cameraInsets: cameraInsets, fence: fence, guidanceMarkers: guidanceMarkers,
                                    cameraMarkers: cameraMarkers, traffic: traffic, ready: nativeReady, onPick: onPick,
                                    onReviewPoint: onReviewPoint, onCameraGesture: onCameraGesture, onMapTap: onMapTap)
                        .overlay {
                            if colorScheme == .dark {
                                NavigationPalette.nightMapTint.opacity(0.22)
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                        }
                        .ignoresSafeArea(.container, edges: extendsUnderSafeArea ? .all : [])
                        .id(session.generation)
                        .accessibilityIdentifier("tencentRouteMap")
                        .accessibilityHidden(!nativeReady)
                        .allowsHitTesting(nativeReady)
                }
                if !nativeReady {
                    Group {
                        if !consent {
                            VStack(alignment: .trailing) {
                                Button("启用交互地图") { askingConsent = true }
                                if rasterLoading != nil || (raster == nil && !rasterFailed) {
                                    ProgressView("正在加载地图底图…").font(.footnote)
                                } else if rasterFailed {
                                    Button("底图加载失败，重试", action: retryRaster)
                                }
                            }
                        } else if case let .failed(message) = session.status {
                            mapRetry(message)
                        } else if session.status == .delayed {
                            mapRetry("腾讯底图响应较慢，仍在加载。")
                        } else {
                            ProgressView("正在加载腾讯地图…")
                                .allowsHitTesting(false)
                        }
                    }
                    .buttonStyle(.borderless)
                    .padding(12)
                    .padding(.top, extendsUnderSafeArea ? 72 : cameraInsets.top)
                    .padding(.leading, cameraInsets.left)
                    .padding(.trailing, cameraInsets.right)
                    .zIndex(2)
                }
            }
            .task(id: request) {
                guard !request.nativeReady else { raster = nil; return }
                guard request.viewport.width > 0, request.viewport.height > 0 else { return }
                rasterLoading = request
                defer { if rasterLoading == request { rasterLoading = nil } }
                do {
                    if !request.headingUp, raster != nil { try await Task.sleep(for: .milliseconds(160)) }
                    lastRasterRefresh = .now
                    let image = try await TencentRasterBasemap.load(route: route, focus: request.focus,
                                                                    key: key, size: request.viewport, headingUp: request.headingUp,
                                                                    cameraInsets: request.cameraInsets)
                    try Task.checkCancellation()
                    raster = image
                    rasterFailed = false
                } catch {
                    if !Task.isCancelled { rasterFailed = true }
                }
            }
            .onChange(of: pose?.point, initial: true) { _, point in
                guard !nativeReady, rasterLoading == nil, followsLocation, let point else { return }
                if headingUp {
                    if let focus = rasterFocus {
                        let from = TencentRasterBasemap.mercator(focus)
                        let to = TencentRasterBasemap.mercator(point)
                        let pixels = hypot(to.x - from.x, to.y - from.y) * TencentRasterBasemap.drivingWorldPixels
                        guard pixels > 150, Date.now.timeIntervalSince(lastRasterRefresh) >= 2 else { return }
                    }
                    rasterFocus = point
                    return
                }
                if let raster, rasterFocus != nil {
                    let position = raster.project(point, into: geometry.size)
                    let safe = CGRect(origin: .zero, size: geometry.size).insetBy(dx: 55, dy: 55)
                    if safe.contains(position) { return }
                }
                if let rasterFocus, raster == nil, abs(rasterFocus.latitude - point.latitude) < 0.002,
                   abs(rasterFocus.longitude - point.longitude) < 0.002 { return }
                rasterFocus = point
            }
        }
        .overlay(alignment: .top) {
            if showsFenceWarning && roadFence.outside {
                Label("已驶出本地路网覆盖范围，无法继续本地避让规划", systemImage: "exclamationmark.triangle.fill")
                    .font(.subheadline.bold()).foregroundStyle(.white).padding(12)
                    .background(.red, in: RoundedRectangle(cornerRadius: 12)).padding(10)
                    .padding(.top, cameraInsets.top)
                    .padding(.leading, cameraInsets.left)
                    .padding(.trailing, cameraInsets.right)
                    .accessibilityIdentifier("roadFenceExitWarning")
            }
        }
        .task {
            if !session.canMount {
                do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
                session.enableMounting()
            }
        }
        .task { roadFence.load() }
        .task(id: consent && session.canMount ? session.generation : -1) {
            guard consent, session.canMount, session.status == .loading else { return }
            let generation = session.generation
            try? await Task.sleep(for: .seconds(12))
            if !Task.isCancelled { session.expire(generation: generation) }
        }
        .background(Color(uiColor: .secondarySystemBackground))
        .onChange(of: consent) { _, _ in session.reset() }
        .onChange(of: nativeKey) { _, _ in session.reset() }
        .onChange(of: recenterToken) { _, _ in
            if followsLocation && !nativeReady { rasterFocus = pose?.point }
        }
        .onChange(of: headingUp) { _, enabled in
            guard !nativeReady else { return }
            raster = nil
            rasterFocus = enabled ? pose?.point : nil
            rasterFailed = false
        }
        .onChange(of: route?.coordinates) { _, _ in
            guard !nativeReady, !headingUp else { return }
            raster = nil
            rasterFailed = false
            rasterAttempt += 1
        }
        .alert("启用腾讯交互地图", isPresented: $askingConsent) {
            Button("同意并启用") { consent = true }
            Button("取消", role: .cancel) {}
        } message: {
            Text("腾讯地图 SDK 将处理设备和网络信息，以加载地图。可在 SmartMap 设置中关闭。")
        }
    }

    private func retryRaster() {
        rasterFailed = false
        rasterAttempt += 1
    }

    private func mapRetry(_ message: String) -> some View {
        VStack(alignment: .trailing, spacing: 6) {
            Text(message).font(.caption)
            Button("重试交互地图") { retryRaster(); session.reset() }
        }
        .padding(8)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
    }
}

struct TencentRasterBasemap {
    static let drivingWorldPixels: Double = 256 * pow(2, 17.0)
    let image: UIImage
    let center: CGPoint
    let worldPixels: Double
    let requestSize: CGSize

    static func load(route: CustomRoute?, focus: CustomRoute.Point?, key: String, size: CGSize,
                     headingUp: Bool, cameraInsets: UIEdgeInsets) async throws -> TencentRasterBasemap {
        guard !key.isEmpty, size.width > 0, size.height > 0 else { throw URLError(.badURL) }
        let defaultCenter = CustomRoute.Point(latitude: 40.06, longitude: 116.31)
        let points = (focus.map { [$0] } ?? route?.coordinates ?? [defaultCenter]).map(mercator)
        guard let minX = points.map(\.x).min(), let maxX = points.map(\.x).max(),
              let minY = points.map(\.y).min(), let maxY = points.map(\.y).max() else {
            throw URLError(.badURL)
        }
        let width = headingUp ? 1024 : 512
        let height = headingUp ? width : min(1024, max(50, Int((Double(width) * size.height / size.width).rounded())))
        let visible = CGRect(origin: .zero, size: size).inset(by: cameraInsets)
        let sx = CGFloat(width) / size.width
        let sy = CGFloat(height) / size.height
        let available = min(max(1, visible.width - 70) * sx / max(1e-9, maxX - minX),
                            max(1, visible.height - 84) * sy / max(1e-9, maxY - minY))
        let zoom = headingUp ? 16
            : focus != nil ? 16 : route == nil ? 12 : min(18, max(4, Int(floor(log2(available / 256)))))
        // Offset the image request and its projected markers together, keeping the route
        // centered between controls while the basemap still extends to every screen edge.
        let world = 256 * pow(2, Double(zoom))
        let center = CGPoint(x: (minX + maxX) / 2 + (size.width / 2 - visible.midX) * sx / world,
                             y: (minY + maxY) / 2 + (size.height / 2 - visible.midY) * sy / world)
        let longitude = center.x * 360 - 180
        let latitude = atan(sinh(.pi * (1 - 2 * center.y))) * 180 / .pi
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/staticmap/v2/")!
        endpoint.queryItems = [
            .init(name: "center", value: "\(latitude),\(longitude)"),
            .init(name: "zoom", value: String(zoom)),
            .init(name: "size", value: "\(width)*\(height)"),
            .init(name: "scale", value: "1"),
            .init(name: "maptype", value: "roadmap"),
            .init(name: "key", value: key),
        ]
        guard let url = endpoint.url else { throw URLError(.badURL) }
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: url, timeoutInterval: 12))
        guard (response as? HTTPURLResponse)?.statusCode == 200, let image = UIImage(data: data) else {
            throw URLError(.cannotDecodeContentData)
        }
        return .init(image: image, center: center, worldPixels: world,
                     requestSize: CGSize(width: width, height: height))
    }

    func project(_ point: CustomRoute.Point, into size: CGSize) -> CGPoint {
        let position = Self.mercator(point)
        return CGPoint(x: size.width / 2 + (position.x - center.x) * worldPixels * size.width / requestSize.width,
                       y: size.height / 2 + (position.y - center.y) * worldPixels * size.height / requestSize.height)
    }

    static func mercator(_ point: CustomRoute.Point) -> CGPoint {
        let latitude = min(85, max(-85, point.latitude)) * .pi / 180
        return CGPoint(x: (point.longitude + 180) / 360,
                       y: (1 - asinh(tan(latitude)) / .pi) / 2)
    }
}

private struct TencentMapSurface: UIViewRepresentable {
    @Environment(\.colorScheme) private var colorScheme
    let route: CustomRoute?
    let pose: RoutePose?
    let key: String
    let session: TencentMapSession
    let followsLocation: Bool
    let headingUp: Bool
    let showsTraffic: Bool
    let recenterToken: Int
    let cameraInsets: UIEdgeInsets
    var fence: [[CustomRoute.Point]] = []
    var guidanceMarkers: [NavigationMapMarker] = []
    var cameraMarkers: [NavigationMapMarker] = []
    var traffic: RouteTraffic?
    let ready: Bool
    var onPick: ((CustomRoute.Point) -> Void)?
    var onReviewPoint: ((String) -> Void)?
    var onCameraGesture: (() -> Void)?
    var onMapTap: (() -> Void)?

    final class Coordinator {
        var recenterToken: Int?
        weak var map: TencentNativeMap?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        let map = session.acquire(key: key)
        map.setDark(colorScheme == .dark)
        map.frame = container.bounds
        map.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(map)
        context.coordinator.map = map
        return container
    }

    func updateUIView(_ container: UIView, context: Context) {
        let coordinator = context.coordinator
        guard let map = coordinator.map, map.superview === container, session.owns(map) else { return }
        map.setDark(colorScheme == .dark)
        map.cameraInsets = cameraInsets
        guard ready else { return }
        map.onPick = onPick.map { pick in
            { coordinate in pick(.init(latitude: coordinate.latitude, longitude: coordinate.longitude)) }
        }
        map.onReviewPoint = onReviewPoint
        map.onCameraGesture = onCameraGesture
        map.onMapTap = onMapTap
        map.setDrivingView(headingUp)
        map.setTrafficVisible(showsTraffic)
        if session.fence != fence {
            session.fence = fence
            map.displayFence(fence.map { $0.map(Self.coordinate) })
        }
        let geometry = route?.coordinates ?? []
        let path = traffic?.path ?? geometry
        let levels = traffic?.levels
        let shouldFit = session.routeGeometry != geometry
        if shouldFit || session.path != path || session.trafficLevels != levels {
            session.routeGeometry = geometry
            session.path = path
            session.trafficLevels = levels
            map.displayRoute(path.map(Self.coordinate), trafficColors: levels?.map {
                ($0?.color ?? UIColor.systemBlue).withAlphaComponent(0.65)
            } ?? [], fitRoute: shouldFit)
        }
        if session.cameraMarkers != cameraMarkers {
            session.cameraMarkers = cameraMarkers
            map.displayCameraMarkers(cameraMarkers.map { marker in
                var data: [String: Any] = Self.coordinate(marker.point)
                data["title"] = marker.title
                data["symbol"] = marker.symbol
                data["pointID"] = marker.pointID
                return data
            })
        }
        if session.guidanceMarkers != guidanceMarkers {
            session.guidanceMarkers = guidanceMarkers
            map.displayGuidanceMarkers(guidanceMarkers.map { marker in
                var data: [String: Any] = Self.coordinate(marker.point)
                data["title"] = marker.title
                data["symbol"] = marker.symbol
                data["pointID"] = marker.pointID
                return data
            })
        }
        guard let pose else { map.hideMarker(); return }
        if coordinator.recenterToken != recenterToken {
            coordinator.recenterToken = recenterToken
            map.resumeFollowing()
        }
        map.moveMarker(pose.point.coordinate, heading: pose.bearing ?? .nan, follow: followsLocation)
    }

    static func dismantleUIView(_ container: UIView, coordinator: Coordinator) {
        if let map = coordinator.map, map.superview === container {
            map.onPick = nil
            map.onReviewPoint = nil
            map.onCameraGesture = nil
            map.onMapTap = nil
            map.removeFromSuperview()
        }
    }

    private static func coordinate(_ point: CustomRoute.Point) -> [String: Double] {
        ["latitude": point.latitude, "longitude": point.longitude]
    }
}
