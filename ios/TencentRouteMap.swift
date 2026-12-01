import SwiftUI

struct TencentPlaceSuggestion: Decodable, Identifiable {
    private struct Location: Decodable {
        let lat: Double
        let lng: Double
    }

    private struct Response: Decodable {
        let status: Int
        let data: [TencentPlaceSuggestion]?
    }

    let id: String
    let title: String
    let address: String?
    private let location: Location?

    var point: CustomRoute.Point? {
        guard let location, (-90...90).contains(location.lat), (-180...180).contains(location.lng) else { return nil }
        return .init(latitude: location.lat, longitude: location.lng)
    }

    static func search(_ keyword: String, key: String) async throws -> [Self] {
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/place/v1/suggestion")!
        endpoint.queryItems = [URLQueryItem(name: "keyword", value: keyword), .init(name: "key", value: key),
                               .init(name: "page_index", value: "1"), .init(name: "page_size", value: "8")]
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: endpoint.url!, timeoutInterval: 6))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let value = try JSONDecoder().decode(Response.self, from: data)
        guard value.status == 0 else { throw URLError(.badServerResponse) }
        var ids = Set<String>()
        return (value.data ?? []).filter { $0.point != nil && !$0.title.isEmpty && ids.insert($0.id).inserted }
    }
}

struct TencentRoadLabels {
    let intersection: String?
    let street: String?
    let address: String?

    private struct Response: Decodable {
        struct Result: Decodable {
            struct FormattedAddresses: Decodable {
                let recommend: String?
            }

            struct Reference: Decodable {
                struct Place: Decodable {
                    let title: String?
                    let distance: Double?

                    enum CodingKeys: String, CodingKey {
                        case title
                        case distance = "_distance"
                    }
                }

                let crossroad: Place?
                let street: Place?
            }

            let addressReference: Reference?
            let address: String?
            let formattedAddresses: FormattedAddresses?

            enum CodingKeys: String, CodingKey {
                case addressReference = "address_reference"
                case address
                case formattedAddresses = "formatted_addresses"
            }
        }

        let status: Int
        let result: Result?
    }

    static func near(_ point: CustomRoute.Point, key: String) async throws -> TencentRoadLabels {
        guard !key.isEmpty else { throw URLError(.badURL) }
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/geocoder/v1/")!
        let location = String(format: "%.6f,%.6f", locale: Locale(identifier: "en_US_POSIX"),
                              point.latitude, point.longitude)
        endpoint.queryItems = [.init(name: "location", value: location), .init(name: "get_poi", value: "0"),
                               .init(name: "key", value: key)]
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: endpoint.url!, timeoutInterval: 5))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let value = try JSONDecoder().decode(Response.self, from: data)
        guard value.status == 0 else { throw URLError(.badServerResponse) }
        let reference = value.result?.addressReference

        func title(of place: Response.Result.Reference.Place?, within meters: Double) -> String? {
            guard let distance = place?.distance, (0...meters).contains(distance),
                  let name = place?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
            return name
        }

        let address = [value.result?.address, value.result?.formattedAddresses?.recommend]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
        return TencentRoadLabels(intersection: title(of: reference?.crossroad, within: 30),
                                 street: title(of: reference?.street, within: 20), address: address)
    }
}

@MainActor
final class TencentMapSession: ObservableObject {
    enum Status { case loading, ready, failed }

    @Published private(set) var status: Status = .loading
    @Published private(set) var generation = 0
    private var map: TencentNativeMap?
    private var nativeKey: String?

    func acquire(key: String) -> TencentNativeMap {
        if let map, nativeKey == key { return map }
        let map = TencentNativeMap()
        self.map = map
        nativeKey = key
        map.onReady = { [weak self, weak map] in
            DispatchQueue.main.async {
                guard let self, let map, self.map === map else { return }
                self.status = .ready
            }
        }
        map.onFailure = { [weak self, weak map] in
            DispatchQueue.main.async {
                guard let self, let map, self.map === map, self.status == .loading else { return }
                self.status = .failed
            }
        }
        map.configure(key)
        return map
    }

    func reset() {
        map = nil
        nativeKey = nil
        status = .loading
        generation += 1
    }

    func expire(generation: Int) {
        if self.generation == generation, status == .loading { status = .failed }
    }
}

struct TencentRoutePreview: View {
    let route: CustomRoute?
    let points: [RouteResult.ReviewPoint]
    let pose: RoutePose?
    let key: String
    let nativeKey: String
    @ObservedObject var session: TencentMapSession
    let followsLocation: Bool
    var headingUp = false
    var showsTraffic = false
    var recenterToken = 0

    @ObservedObject private var roadFence = RoadFenceStore.shared
    @ObservedObject private var restrictionPoints = RestrictionPointStore.shared

    private var displayedPoints: [RouteResult.ReviewPoint] {
        if points.isEmpty { return restrictionPoints.points }
        var reviewed = Dictionary(points.map { (CustomRoute.Point(latitude: $0.latitude, longitude: $0.longitude), $0) }, uniquingKeysWith: { first, _ in first })
        let all = restrictionPoints.points.map { point in
            let key = CustomRoute.Point(latitude: point.latitude, longitude: point.longitude)
            guard var review = reviewed.removeValue(forKey: key) else { return point }
            review.sourceCategory = point.sourceCategory
            review.updatedAt = point.updatedAt
            return review
        }
        return all + Array(reviewed.values)
    }

    @AppStorage("smartmap.tencentMapConsent") private var consent = false
    @State private var showingPointLegend = true
    @State private var askingConsent = false
    @State private var rasterAttempt = 0
    @State private var raster: TencentRasterBasemap?
    @State private var rasterFocus: CustomRoute.Point?
    @State private var rasterFailed = false
    @State private var lastRasterRefresh = Date.distantPast
    @State private var rasterLoading: RasterRequest?
    private func legendRow(_ title: String, color: Color) -> some View {
        Label { Text(title) } icon: { Image(systemName: "mappin").foregroundStyle(color) }
    }

    private var nativeReady: Bool { consent && session.status == .ready }

    private struct RasterRequest: Equatable {
        let attempt: Int
        let focus: CustomRoute.Point?
        let headingUp: Bool
        let nativeReady: Bool
    }

    var body: some View {
        GeometryReader { geometry in
            let request = RasterRequest(attempt: rasterAttempt, focus: rasterFocus, headingUp: headingUp, nativeReady: nativeReady)
            ZStack(alignment: .topTrailing) {
                if consent && session.status != .failed {
                    TencentMapSurface(route: route, points: displayedPoints, pose: pose, key: nativeKey, session: session,
                                      followsLocation: followsLocation, headingUp: headingUp, showsTraffic: showsTraffic,
                                      recenterToken: recenterToken, fence: roadFence.geometry?.edges ?? [])
                        .id(session.generation)
                        .accessibilityIdentifier("tencentRouteMap")
                        .accessibilityHidden(!nativeReady)
                }
                if !nativeReady {
                    RouteCanvas(route: route, points: displayedPoints, pose: pose, basemap: raster, headingUp: headingUp, fence: roadFence.geometry?.edges ?? [])
                    if !consent {
                        VStack(alignment: .trailing, spacing: 6) {
                            Button("启用交互地图") { askingConsent = true }
                                .buttonStyle(.borderedProminent)
                            if rasterFailed {
                                Button("重试底图") { rasterFailed = false; rasterAttempt += 1 }
                                    .buttonStyle(.bordered)
                                    .background(.regularMaterial, in: Capsule())
                            }
                        }
                        .padding(12)
                    } else if session.status == .failed {
                        Button(raster == nil && rasterFailed ? "重试地图" : "重试交互地图") {
                            session.reset()
                            rasterFailed = false
                            rasterAttempt += 1
                        }
                        .buttonStyle(.bordered)
                        .background(.regularMaterial, in: Capsule())
                        .padding(12)
                    }
                    if raster == nil && !rasterFailed {
                        ProgressView("正在加载底图…")
                            .font(.caption)
                            .padding(8)
                            .background(.regularMaterial, in: Capsule())
                            .padding(10)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                            .allowsHitTesting(false)
                    }
                }
            }
            .overlay(alignment: .top) {
                if roadFence.outside {
                    Label("已驶出本地路网覆盖范围，无法继续本地避让规划", systemImage: "exclamationmark.triangle.fill")
                        .font(.subheadline.bold()).foregroundStyle(.white).padding(12)
                        .background(.red, in: RoundedRectangle(cornerRadius: 12)).padding(10)
                        .accessibilityIdentifier("roadFenceExitWarning")
                }
            }
            .overlay(alignment: .bottomLeading) {
                DisclosureGroup("点位图例", isExpanded: $showingPointLegend) {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("本地路网电子围栏", systemImage: "square.dashed").foregroundStyle(.orange)
                        legendRow("进京证", color: Color(red: 0.90, green: 0.11, blue: 0))
                        legendRow("早晚高峰", color: Color(red: 1, green: 0.59, blue: 0.12))
                        legendRow("进京证和早晚高峰", color: Color(red: 0.22, green: 0.40, blue: 1))
                        legendRow("48小时内更新", color: .black)
                    }.padding(.top, 6)
                }
                .font(.caption).padding(10).frame(width: 190)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                .padding(10)
            }
            .task { restrictionPoints.load(); roadFence.load() }
            .task(id: request) {
                guard !request.nativeReady else { return }
                rasterLoading = request
                defer { if rasterLoading == request { rasterLoading = nil } }
                do {
                    lastRasterRefresh = .now
                    let image = try await TencentRasterBasemap.load(route: route, focus: request.focus,
                                                                    key: key, size: geometry.size, headingUp: request.headingUp)
                    try Task.checkCancellation()
                    raster = image
                    rasterFailed = false
                } catch {
                    if !Task.isCancelled { rasterFailed = true }
                }
            }
            .task(id: consent ? session.generation : -1) {
                guard consent, session.status == .loading else { return }
                let generation = session.generation
                try? await Task.sleep(for: .seconds(12))
                if !Task.isCancelled { session.expire(generation: generation) }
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
        .background(Color(uiColor: .secondarySystemBackground))
        .onChange(of: consent) { _, _ in
            session.reset()
            rasterFailed = false
            rasterAttempt += 1
        }
        .onChange(of: nativeKey) { _, _ in
            session.reset()
            rasterAttempt += 1
        }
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
}

struct TencentRasterBasemap {
    static let drivingWorldPixels: Double = 256 * pow(2, 17.0)
    let image: UIImage
    let center: CGPoint
    let worldPixels: Double
    let requestSize: CGSize

    static func load(route: CustomRoute?, focus: CustomRoute.Point?, key: String, size: CGSize,
                     headingUp: Bool) async throws -> TencentRasterBasemap {
        guard !key.isEmpty, size.width > 0, size.height > 0 else { throw URLError(.badURL) }
        let defaultCenter = CustomRoute.Point(latitude: 40.06, longitude: 116.31)
        let points = (focus.map { [$0] } ?? route?.coordinates ?? [defaultCenter]).map(mercator)
        guard let minX = points.map(\.x).min(), let maxX = points.map(\.x).max(),
              let minY = points.map(\.y).min(), let maxY = points.map(\.y).max() else {
            throw URLError(.badURL)
        }
        let width = 512
        let height = headingUp ? width : min(1200, max(50, Int((Double(width) * size.height / size.width).rounded())))
        let center = CGPoint(x: (minX + maxX) / 2, y: (minY + maxY) / 2)
        let available = min(Double(width - 140) / max(1e-9, maxX - minX),
                            Double(max(1, height - 140)) / max(1e-9, maxY - minY))
        let zoom = headingUp ? 16
            : focus != nil ? 16 : route == nil ? 12 : min(18, max(4, Int(floor(log2(available / 256)))))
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
        return .init(image: image, center: center, worldPixels: 256 * pow(2, Double(zoom)),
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
    let route: CustomRoute?
    let points: [RouteResult.ReviewPoint]
    let pose: RoutePose?
    let key: String
    let session: TencentMapSession
    let followsLocation: Bool
    let headingUp: Bool
    let showsTraffic: Bool
    let recenterToken: Int
    var fence: [[CustomRoute.Point]] = []
    final class Coordinator {
        var recenterToken: Int?
        var fence: [[CustomRoute.Point]]?
        var path: [CustomRoute.Point]?
        var points: [RouteResult.ReviewPoint]?
        weak var map: TencentNativeMap?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        let map = session.acquire(key: key)
        map.frame = container.bounds
        map.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(map)
        context.coordinator.map = map
        return container
    }

    func updateUIView(_ container: UIView, context: Context) {
        let coordinator = context.coordinator
        guard let map = coordinator.map, map.superview === container else { return }
        map.setDrivingView(headingUp)
        map.setTrafficVisible(showsTraffic)
        if coordinator.fence != fence {
            coordinator.fence = fence
            map.displayFence(fence.map { $0.map(Self.coordinate) })
        }
        let path = route?.coordinates ?? []
        if coordinator.path != path || coordinator.points != points {
            coordinator.path = path
            coordinator.points = points
            map.displayRoute(path.map(Self.coordinate), reviewPoints: points.map {
                ["latitude": $0.latitude, "longitude": $0.longitude, "matched": $0.matched, "name": $0.name ?? "点位", "markerKind": $0.markerKind]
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
        if let map = coordinator.map, map.superview === container { map.removeFromSuperview() }
    }

    private static func coordinate(_ point: CustomRoute.Point) -> [String: Double] {
        ["latitude": point.latitude, "longitude": point.longitude]
    }
}
