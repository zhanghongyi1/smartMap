import SwiftUI
import AVFoundation
import CoreLocation
import UniformTypeIdentifiers

@main
struct SmartMapApp: App {
    var body: some Scene {
        WindowGroup { RouteScreen() }
    }
}

struct RouteResult: Decodable {
    struct Turn: Decodable {
        let distance: Double
        let direction: String
        let roadName: String
    }

    struct ReviewPoint: Decodable, Equatable {
        let latitude: Double
        let longitude: Double
        let name: String?
        let matched: Bool
        var reviewReason: String? = nil
        var sourceCategory: String? = nil
        var updatedAt: Date? = nil

        var markerKind: String {
            if let updatedAt, (0..<172800).contains(Date.now.timeIntervalSince(updatedAt)) { return "recent" }
            switch sourceCategory {
            case "3", "4": return "peak"
            case "5", "6": return "both"
            default: return "permit"
            }
        }
        var markerColor: Color {
            switch markerKind {
            case "recent": return .black
            case "peak": return Color(red: 1, green: 0.59, blue: 0.12)
            case "both": return Color(red: 0.22, green: 0.40, blue: 1)
            default: return Color(red: 0.90, green: 0.11, blue: 0)
            }
        }
    }

    struct Junction: Decodable {
        struct Branch: Decodable {
            let direction: String
            let selected: Bool
        }

        let distance: Double
        let branches: [Branch]
    }

    struct RoadSection: Decodable {
        let startIndex: Int
        let endIndex: Int
    }

    var route: CustomRoute
    let turns: [Turn]
    let distanceMeters: Double
    let durationSeconds: Double?
    let originGapMeters: Double?
    let destinationGapMeters: Double?
    var destinationCoordinate: CustomRoute.Point? = nil
    let points: [ReviewPoint]
    let blockerCount: Int
    let needsReview: Bool
    var junctions: [Junction]? = nil
    var trafficSignals: [Double]? = nil
    var segmentSeconds: [Double]? = nil
    var roadSections: [RoadSection]? = nil
    var alternatives: [RouteResult]? = nil

    var originGapNotice: String? {
        guard let gap = originGapMeters, gap.isFinite, gap >= 80 else { return nil }
        return "起点距可接入道路直线约 \(Int(gap.rounded())) 米"
    }

    var destinationGapNotice: String? {
        guard let gap = destinationGapMeters, gap.isFinite, gap >= 80 else { return nil }
        return "驾车终点距目的地直线约 \(Int(gap.rounded())) 米"
    }

    func upcomingJunction(after progress: Double) -> Junction? {
        junctions?.first { $0.distance > progress && $0.distance <= progress + 350 }
    }

    func nextManeuver(after progress: Double) -> Turn? {
        let turn = turns.first { $0.distance > progress }
        guard let junction = upcomingJunction(after: progress),
              junction.distance < (turn?.distance ?? .infinity) - 20,
              let branch = junction.branches.first(where: \.selected) else { return turn }
        return Turn(distance: junction.distance, direction: branch.direction, roadName: "")
    }
}

private struct RouteScreen: View {
    private enum EndpointField: Hashable { case origin, destination }

    private struct SuggestionQuery: Equatable {
        let field: EndpointField
        let keyword: String
    }

    @FocusState private var focusedEndpoint: EndpointField?
    @State private var originPlace: TencentPlaceSuggestion?
    @State private var destinationPlace: TencentPlaceSuggestion?
    @State private var suggestions: [TencentPlaceSuggestion] = []
    @State private var loadedQuery: SuggestionQuery?
    @State private var suggestionFailed = false
    @State private var lastSuggestionRequest: ContinuousClock.Instant?
    @State private var suggestionCache: [String: [TencentPlaceSuggestion]] = [:]
    @StateObject private var location = CurrentLocation()
    @StateObject private var mapSession = TencentMapSession()
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var usingLiveOrigin = false
    @State private var requestedInitialLocation = false
    @State private var liveOriginFix: CurrentLocation.Fix?
    // Coordinates survive endpoint swaps independently of their display labels.
    @State private var originCoordinate: CustomRoute.Point?
    @State private var destinationCoordinate: CustomRoute.Point?
    @State private var locateCameraRequest = 0
#if targetEnvironment(simulator)
    @State private var origin = "北京市联想全球总部"
#else
    @State private var origin = ""
#endif
    @State private var destination = "北京市龙跃苑四区"
    @AppStorage("smartmap.backgroundNavigation") private var backgroundNavigation = true
    @AppStorage("smartmap.tencentMapConsent") private var mapConsent = false
    @AppStorage("smartmap.nativeMapKey") private var nativeMapOverride = ""
    @State private var selectedRouteIndex = 0
    @State private var result: RouteResult?
    @State private var task: Task<Void, Never>?
    @State private var error: String?
    @State private var showingSettings = false
    @State private var importing = false
    @State private var importError: String?
    @State private var updateTask: Task<Void, Never>?
    @State private var updateStatus: String?

    private var tencentMapKey: String {
        Bundle.main.object(forInfoDictionaryKey: "TencentWebServiceKey") as? String ?? ""
    }

    private var nativeMapKey: String {
        let value = nativeMapOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? tencentMapKey : value
    }

    private var suggestionQuery: SuggestionQuery? {
        guard result == nil, task == nil, let field = focusedEndpoint else { return nil }
        let value = field == .origin ? origin : destination
        let selected = field == .origin ? originPlace : destinationPlace
        let coordinate = field == .origin ? originCoordinate : destinationCoordinate
        let keyword = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty, selected == nil, coordinate == nil, field != .origin || liveOriginFix == nil,
              keyword.range(of: #"^\s*[+-]?\d+(?:\.\d+)?\s*[,，]\s*[+-]?\d+(?:\.\d+)?\s*$"#,
                            options: .regularExpression) == nil else { return nil }
        return .init(field: field, keyword: keyword)
    }

    private var canPlan: Bool {
        updateTask == nil && suggestionQuery == nil &&
            !origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !destination.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            if let result {
                let choices = Array((result.alternatives ?? [result]).prefix(2))
                let selected = min(selectedRouteIndex, choices.count - 1)
                let displayed = choices[selected]
                RouteOverview(result: displayed, alternatives: choices, selectedIndex: selected,
                              onSelect: { selectedRouteIndex = $0 }, mapKey: tencentMapKey, nativeKey: nativeMapKey, mapSession: mapSession,
                              location: location,
                              backgroundNavigation: backgroundNavigation,
                              rerouting: task != nil, rerouteError: error,
                              onReroute: { reroute(displayed, from: $0) }) {
                    task?.cancel()
                    error = nil
                    self.result = nil
                }
            } else {
                TencentRoutePreview(route: nil, points: [], pose: location.latest.map(RoutePose.live),
                                    key: tencentMapKey, nativeKey: nativeMapKey, session: mapSession,
                                    followsLocation: location.wantsTracking,
                                    recenterToken: locateCameraRequest, extendsUnderSafeArea: true)
                    .overlay(alignment: .topTrailing) {
                        Button { showingSettings = true } label: {
                            Image(systemName: "gearshape")
                                .font(.title2)
                                .frame(width: 48, height: 48)
                                .background(.regularMaterial, in: Circle())
                        }
                        .accessibilityLabel("设置")
                        .disabled(task != nil)
                        .padding(16)
                    }
                    .overlay(alignment: .bottom) {
                        VStack(alignment: .trailing, spacing: 0) {
                            Button(action: useCurrentOrigin) {
                                Image(systemName: "location.fill")
                                    .font(.title3)
                                    .frame(width: 46, height: 46)
                                    .background(.regularMaterial, in: Circle())
                            }
                            .accessibilityLabel("使用当前位置")
                            .accessibilityIdentifier("useCurrentLocation")
                            .disabled(task != nil)
                            .padding(14)
                            searchCard
                        }
                    }
                    .toolbar(.hidden, for: .navigationBar)
            }
        }
        .sheet(isPresented: $showingSettings) { settings }
        .task(id: suggestionQuery) { await loadSuggestions(for: suggestionQuery) }
        .onReceive(location.$latest) { fix in
            if let fix { RoadFenceStore.shared.receive(fix) }
            guard usingLiveOrigin, result == nil, task == nil else { return }
            if let fix {
                acceptCurrentOrigin(fix)
            } else if liveOriginFix != nil {
                liveOriginFix = nil
                originCoordinate = nil
                origin = ""
            }
        }
        .task(id: originCoordinate) {
            guard let point = originCoordinate, origin == "当前位置",
                  let address = try? await TencentRoadLabels.near(point, key: tencentMapKey).address,
                  !Task.isCancelled, originCoordinate == point, origin == "当前位置" else { return }
            origin = address
        }
        .task(id: destinationCoordinate) {
            guard let point = destinationCoordinate, destination == "当前位置",
                  let address = try? await TencentRoadLabels.near(point, key: tencentMapKey).address,
                  !Task.isCancelled, destinationCoordinate == point, destination == "当前位置" else { return }
            destination = address
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            location.setForeground(phase == .active)
#if !targetEnvironment(simulator)
            if phase == .active, !requestedInitialLocation {
                requestedInitialLocation = true
                useCurrentOrigin()
            }
#endif
        }
    }

    private func useCurrentOrigin() {
        focusedEndpoint = nil
        originPlace = nil
        usingLiveOrigin = true
        originCoordinate = nil
        liveOriginFix = nil
        origin = ""
        locateCameraRequest += 1
        location.locate()
        if let fix = location.latest { acceptCurrentOrigin(fix) }
    }

    private func acceptCurrentOrigin(_ fix: CurrentLocation.Fix) {
        guard liveOriginFix == nil, location.hasPreciseLocation, fix.isUsableForNavigation() else { return }
        liveOriginFix = fix
        originCoordinate = fix.point
        origin = "当前位置"
    }

    private func setManualOrigin(_ text: String) {
        originPlace = nil
        usingLiveOrigin = false
        originCoordinate = nil
        liveOriginFix = nil
        origin = text
    }

    private func loadSuggestions(for query: SuggestionQuery?) async {
        guard let query else { return }
        do {
            // Debounce typing and cap outgoing requests even when typing slowly.
            let clock = ContinuousClock()
            var deadline = clock.now.advanced(by: .milliseconds(350))
            if let lastSuggestionRequest {
                deadline = max(deadline, lastSuggestionRequest.advanced(by: .milliseconds(800)))
            }
            try await clock.sleep(until: deadline)
            try Task.checkCancellation()
            guard query == suggestionQuery else { return }
            let places: [TencentPlaceSuggestion]
            if let cached = suggestionCache[query.keyword] {
                places = cached
            } else {
                lastSuggestionRequest = clock.now
                places = try await TencentPlaceSuggestion.search(query.keyword, key: tencentMapKey)
                try Task.checkCancellation()
                // Bound memory during a long editing session; failures are never cached.
                if suggestionCache.count >= 20 { suggestionCache.removeAll(keepingCapacity: true) }
                suggestionCache[query.keyword] = places
            }
            guard !Task.isCancelled, query == suggestionQuery else { return }
            suggestions = places
            suggestionFailed = false
        } catch {
            guard !Task.isCancelled, query == suggestionQuery else { return }
            suggestions = []
            suggestionFailed = true
        }
        loadedQuery = query
    }

    private func selectPlace(_ place: TencentPlaceSuggestion, for field: EndpointField) {
        switch field {
        case .origin:
            setManualOrigin(place.title)
            originPlace = place
        case .destination:
            destinationCoordinate = nil
            destination = place.title
            destinationPlace = place
        }
        focusedEndpoint = nil
        error = nil
    }

    @ViewBuilder
    private func suggestionList(for query: SuggestionQuery) -> some View {
        if loadedQuery != query {
            ProgressView("正在查询腾讯地点…").font(.footnote)
        } else if suggestions.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text(suggestionFailed ? "暂时无法获取腾讯地点建议" : "未找到匹配地点")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("使用输入地址") { focusedEndpoint = nil }.font(.footnote)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(suggestions) { place in
                        Button { selectPlace(place, for: query.field) } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(place.title).foregroundStyle(.primary)
                                if let address = place.address, !address.isEmpty {
                                    Text(address).font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 7)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("tencentPlaceSuggestion")
                        Divider()
                    }
                }
            }
            .frame(maxHeight: 158)
            .accessibilityIdentifier("tencentPlaceSuggestions")
        }
    }

    private var searchCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                VStack(spacing: 10) {
                    HStack(spacing: 10) {
                        Image(systemName: "circle.inset.filled").foregroundStyle(NavigationPalette.accent)
                            .accessibilityHidden(true)
                        TextField("起点", text: Binding(get: { origin }, set: setManualOrigin))
                            .focused($focusedEndpoint, equals: .origin)
                            .accessibilityIdentifier("origin")
                    }
                    Divider()
                    HStack(spacing: 10) {
                        Image(systemName: "mappin.circle.fill").foregroundStyle(NavigationPalette.destination)
                            .accessibilityHidden(true)
                        TextField("终点", text: Binding(get: { destination }, set: {
                            destinationPlace = nil
                            destinationCoordinate = nil
                            destination = $0
                        }))
                            .focused($focusedEndpoint, equals: .destination)
                            .accessibilityIdentifier("destination")
                    }
                }
                Button("交换起终点", systemImage: "arrow.up.arrow.down") {
                    let previous = origin
                    let previousCoordinate = originCoordinate ?? liveOriginFix?.point
                    let nextCoordinate = destinationCoordinate
                    let previousPlace = originPlace
                    let nextPlace = destinationPlace
                    setManualOrigin(destination)
                    originPlace = nextPlace
                    originCoordinate = nextCoordinate
                    destination = previous
                    destinationCoordinate = previousCoordinate
                    destinationPlace = previousPlace
                    focusedEndpoint = nil
                }
                .labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
            }
            .padding(12)
            .background(Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 15))
            if let suggestionQuery {
                suggestionList(for: suggestionQuery)
                    .frame(height: 158, alignment: .topLeading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if usingLiveOrigin && location.isLocating && liveOriginFix == nil {
                ProgressView("正在获取位置…").font(.footnote)
            } else if let message = location.message {
                Text(message).font(.footnote).foregroundStyle(.secondary)
                if usingLiveOrigin, location.hasLocationAccess, !location.hasPreciseLocation {
                    Button("本次使用精确位置") { location.requestPreciseLocation() }.font(.footnote)
                }
                if location.canOpenSettings {
                    Button("打开定位设置") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }.font(.footnote)
                }
            }
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            if task != nil {
                Button("取消规划", role: .cancel) { task?.cancel() }
                    .frame(maxWidth: .infinity)
            } else {
                HStack {
                    Button(action: plan) {
                        Text("规划避让路线").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("planRoute")
                }
                .disabled(!canPlan)
            }
        }
        .padding(16)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomCard())
    }

    private var settings: some View {
        NavigationStack {
            Form {
                Section("权限与导航") {
                    LabeledContent("位置", value: locationPermissionLabel)
                    if location.authorization == .notDetermined {
                        Button("允许使用位置", systemImage: "location") { location.requestLocationAccess() }
                    }
                    if location.hasLocationAccess, !location.hasPreciseLocation {
                        Button("本次使用精确位置", systemImage: "location.circle") { location.requestPreciseLocation() }
                    }
                    Toggle("锁屏时继续更新导航进度", isOn: $backgroundNavigation)
                    Button("打开 iPhone 系统设置", systemImage: "gear") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                }
                Section("地图显示") {
                    DisclosureGroup("腾讯地图与导航 SDK Key") {
                        SecureField("替换腾讯 SDK Key", text: $nativeMapOverride)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    if mapConsent {
                        Button("关闭腾讯交互地图") {
                            mapConsent = false
                            TencentNativeMap.revokeConsent()
                        }
                    }
                }
                Section("地图数据") {
                    Label("已内置北京全境离线路网", systemImage: "map")
                        .font(.footnote).foregroundStyle(.secondary)
                    if updateTask != nil {
                        ProgressView("正在下载数据…")
                        Button("取消更新", role: .cancel) { updateTask?.cancel() }
                    } else {
                        Button("下载起终点周边路网", systemImage: "arrow.down.circle") {
                            updateData(roads: true)
                        }
                        .disabled(task != nil || location.isLocating)
                        Button("更新违章点位", systemImage: "arrow.clockwise") {
                            updateData(roads: false)
                        }
                        .disabled(task != nil)
                    }
                    if let updateStatus {
                        Text(updateStatus).font(.footnote).foregroundStyle(.secondary)
                    }
                    Link("路网 © OpenStreetMap 贡献者",
                         destination: URL(string: "https://www.openstreetmap.org/copyright")!)
                        .font(.footnote)
                }
                Section("路线文件") {
                    Button("导入路线 JSON", systemImage: "square.and.arrow.down") {
                        importError = nil
                        importing = true
                    }
                    .disabled(updateTask != nil)
                    if let importError {
                        Text(importError).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { showingSettings = false }
                }
            }
            .fileImporter(isPresented: $importing, allowedContentTypes: [.json], onCompletion: importRoute)
        }
    }

    private var locationPermissionLabel: String {
        switch location.authorization {
        case .notDetermined: return "尚未授权"
        case .restricted: return "系统限制"
        case .denied: return "未允许"
        case .authorizedWhenInUse, .authorizedAlways:
            return location.hasPreciseLocation ? "允许 · 精确" : "允许 · 大致"
        @unknown default: return "状态未知"
        }
    }

    private func importRoute(_ outcome: Result<URL, Error>) {
        do {
            let url = try outcome.get()
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            let route = try CustomRoute.load(Data(contentsOf: url))
            let turns = try RouteEngine.navigationTurns(for: route.coordinates)
            result = RouteResult(route: route, turns: turns, distanceMeters: RouteTrack(route).length,
                                 durationSeconds: nil, originGapMeters: nil, destinationGapMeters: nil,
                                 points: [], blockerCount: 0, needsReview: true)
            error = nil
            showingSettings = false
        } catch {
            importError = "无法导入路线。请选择 SmartMap 导出的 GCJ-02 JSON。"
        }
    }

    private func updateData(roads: Bool) {
        let start = originCoordinate?.routeInput ?? liveOriginFix?.originText ?? originPlace?.point?.routeInput ?? origin
        let end = destinationCoordinate?.routeInput ?? destinationPlace?.point?.routeInput ?? destination
        updateStatus = nil
        updateTask = Task {
            defer { updateTask = nil }
            do {
                let count: Int
                if roads {
                    let (from, to) = try await RouteEngine().resolveEndpoints(origin: start, destination: end,
                                                                              geocoderKey: tencentMapKey)
                    count = try await RouteDataUpdates.refreshRoads(from: from, to: to)
                    RoadFenceStore.shared.load(force: true)
                } else {
                    count = try await RouteDataUpdates.refreshCameras()
                    RestrictionPointStore.shared.load(force: true)
                }
                updateStatus = roads ? "已下载周边路网，共 \(count) 条道路。" : "已更新 \(count) 个违章点位。"
            } catch {
                if Task.isCancelled {
                    updateStatus = "已取消更新。"
                } else {
                    let action = roads ? "路网下载" : "违章点位更新"
                    updateStatus = "\(action)失败，已保留现有数据。\n\(error.localizedDescription)"
                }
            }
        }
    }

    private func plan() {
        let originMotion = liveOriginFix.flatMap { $0.isUsableForNavigation() ? $0.motion : nil }
        let originName = originCoordinate != nil ? origin : originPlace?.title
        focusedEndpoint = nil
        requestRoute(from: originCoordinate?.routeInput ?? liveOriginFix?.originText ?? originPlace?.point?.routeInput ?? origin,
                     to: destinationCoordinate?.routeInput ?? destinationPlace?.point?.routeInput ?? destination,
                     originMotion: originMotion, originName: originName,
                     destinationName: destinationCoordinate != nil ? destination : destinationPlace?.title)
    }

    private func reroute(_ route: RouteResult, from fix: CurrentLocation.Fix) {
        guard let destination = route.destinationCoordinate ?? route.route.coordinates.last else { return }
        let destinationText = String(format: "%.6f, %.6f", locale: Locale(identifier: "en_US_POSIX"),
                                     destination.longitude, destination.latitude)
        requestRoute(from: fix.originText, to: destinationText,
                     originMotion: fix.motion, originName: "当前位置", destinationName: route.route.destinationName)
    }

    private func requestRoute(from: String, to: String, originMotion: [String: Double]?,
                              originName: String? = nil, destinationName: String? = nil) {
        guard task == nil else { return }
        error = nil
        task = Task {
            defer { task = nil }
            do {
                let data = try await RouteEngine().plan(origin: from, destination: to,
                                                        geocoderKey: tencentMapKey, originMotion: originMotion)
                try Task.checkCancellation()
                var response = try JSONDecoder().decode(RouteResult.self, from: data)
                if let originName { response.route.originName = originName }
                if let destinationName { response.route.destinationName = destinationName }
                if var choices = response.alternatives {
                    for index in choices.indices {
                        if let originName { choices[index].route.originName = originName }
                        if let destinationName { choices[index].route.destinationName = destinationName }
                    }
                    response.alternatives = choices
                }
                selectedRouteIndex = 0
                result = response

            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
        }
    }

}

struct RoutePose {
    let point: CustomRoute.Point
    let from: CustomRoute.Point
    let to: CustomRoute.Point

    var bearing: Double? {
        let east = (to.longitude - from.longitude) * cos(point.latitude * .pi / 180)
        let north = to.latitude - from.latitude
        return east == 0 && north == 0 ? nil : atan2(east, north)
    }

    static func live(_ fix: CurrentLocation.Fix) -> RoutePose {
        let point = fix.point
        guard let heading = fix.motion?["heading"] else {
            return .init(point: point, from: point, to: point)
        }
        let radians = heading * .pi / 180
        let ahead = CustomRoute.Point(latitude: point.latitude + cos(radians) / 10_000,
            longitude: point.longitude + sin(radians) / (10_000 * max(0.1, cos(point.latitude * .pi / 180))))
        return .init(point: point, from: point, to: ahead)
    }
}

struct RouteTrack {
    let points: [CustomRoute.Point]
    let distances: [Double]
    private let elapsedSeconds: [Double]?

    init(_ route: CustomRoute, segmentSeconds: [Double]? = nil) {
        points = route.coordinates
        var distances = [0.0]
        for (a, b) in zip(points, points.dropFirst()) {
            // Match the planner's replay distance, so turns and the marker agree.
            let longitudeScale = cos(b.latitude * .pi / 180)
            let segment = 111_195 * hypot((b.longitude - a.longitude) * longitudeScale, b.latitude - a.latitude)
            distances.append(distances.last! + segment)
        }
        self.distances = distances
        if let segmentSeconds, segmentSeconds.count == distances.count - 1,
           segmentSeconds.allSatisfy({ $0.isFinite && $0 >= 0 }) {
            var elapsed = [0.0]
            for seconds in segmentSeconds { elapsed.append(elapsed.last! + seconds) }
            elapsedSeconds = elapsed
        } else {
            elapsedSeconds = nil
        }
    }

    var length: Double { distances.last ?? 0 }

    func timeRemaining(at distance: Double) -> Double? {
        guard let elapsedSeconds, let total = elapsedSeconds.last else { return nil }
        guard distance < length else { return 0 }
        let end = segmentEnd(after: distance)
        guard end > 0 else { return total }
        let fraction = (distance - distances[end - 1]) / (distances[end] - distances[end - 1])
        let traveled = elapsedSeconds[end - 1] + fraction * (elapsedSeconds[end] - elapsedSeconds[end - 1])
        return max(0, total - traveled)
    }

    private func segmentEnd(after distance: Double) -> Int {
        var low = 0
        var high = distances.count
        while low < high {
            let middle = (low + high) / 2
            if distances[middle] <= distance { low = middle + 1 } else { high = middle }
        }
        return low
    }

    func nearestDistance(to point: CustomRoute.Point, within tolerance: Double,
                         allowed: ClosedRange<Double>, heading: Double?) -> Double? {
        var bestScore = Double.infinity
        var match: Double?
        let scale = 111_195 * cos(point.latitude * .pi / 180)
        for index in points.indices.dropFirst() {
            let a = points[index - 1], b = points[index]
            let x = (b.longitude - a.longitude) * scale
            let y = (b.latitude - a.latitude) * 111_195
            let squared = x * x + y * y
            guard squared > 0 else { continue }
            let east = (point.longitude - a.longitude) * scale
            let north = (point.latitude - a.latitude) * 111_195
            let t = min(1, max(0, (east * x + north * y) / squared))
            let gap = hypot(east - x * t, north - y * t)
            let progress = distances[index - 1] + t * (distances[index] - distances[index - 1])
            guard gap <= tolerance, allowed.contains(progress) else { continue }
            var score = gap
            if let heading {
                let bearing = atan2(x, y) * 180 / .pi
                let angle = abs((bearing - heading + 540).truncatingRemainder(dividingBy: 360) - 180)
                if angle > 105 { continue }
                score += angle * 0.2
            }
            if score < bestScore {
                bestScore = score
                match = progress
            }
        }
        return match
    }

    func pose(at distance: Double) -> RoutePose {
        let distance = min(max(0, distance), length)
        let next = segmentEnd(after: distance)
        let index = next < distances.count ? next : distances.lastIndex { $0 < length }.map { $0 + 1 } ?? 0
        guard index > 0 else {
            return RoutePose(point: points[0], from: points[0], to: points[0])
        }
        let previous = index - 1
        let fraction = (distance - distances[previous]) / (distances[index] - distances[previous])
        let a = points[previous], b = points[index]
        let point = CustomRoute.Point(latitude: a.latitude + (b.latitude - a.latitude) * fraction,
                                      longitude: a.longitude + (b.longitude - a.longitude) * fraction)
        return RoutePose(point: point, from: a, to: b)
    }

    func drivingPose(at distance: Double) -> RoutePose {
        let current = pose(at: distance)
        let from = pose(at: distance - 18).point
        let to = pose(at: distance + 18).point
        return from == to ? current : RoutePose(point: current.point, from: from, to: to)
    }

}

private struct RouteOverview: View {
    let result: RouteResult
    let alternatives: [RouteResult]
    let selectedIndex: Int
    let onSelect: (Int) -> Void
    let mapKey: String
    let nativeKey: String
    let mapSession: TencentMapSession
    let backgroundNavigation: Bool
    @ObservedObject var location: CurrentLocation
    @State private var live = false
    @State private var navigation = LiveRouteNavigation()
    let rerouting: Bool
    let rerouteError: String?
    let onReroute: (CurrentLocation.Fix) -> Void
    let onBack: () -> Void
    let track: RouteTrack
    @State private var distance = 0.0
    @State private var speed = 5.0
    @State private var running = false
    @State private var simulating = false
    @State private var showsOverview = false
    @State private var recenterCamera = 0
    @State private var voice = true
    @State private var lastTurnDistance: Double?
    @State private var speech = AVSpeechSynthesizer()
    @State private var showingPoints = false
    @State private var roadLabels: [CustomRoute.Point: TencentRoadLabels] = [:]
    @AppStorage("smartmap.showTraffic") private var showTraffic = true
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    private let simulationSpeedKPH = 50.0

    init(result: RouteResult, alternatives: [RouteResult], selectedIndex: Int, onSelect: @escaping (Int) -> Void, mapKey: String, nativeKey: String, mapSession: TencentMapSession, location: CurrentLocation,
         backgroundNavigation: Bool, rerouting: Bool, rerouteError: String?, onReroute: @escaping (CurrentLocation.Fix) -> Void,
         onBack: @escaping () -> Void) {
        self.result = result
        self.alternatives = alternatives
        self.selectedIndex = selectedIndex
        self.onSelect = onSelect
        self.mapKey = mapKey
        self.nativeKey = nativeKey
        self.mapSession = mapSession
        self.location = location
        self.backgroundNavigation = backgroundNavigation
        self.onBack = onBack
        self.rerouting = rerouting
        self.rerouteError = rerouteError
        self.onReroute = onReroute
        track = RouteTrack(result.route, segmentSeconds: result.segmentSeconds)
    }

    private var liveFix: CurrentLocation.Fix? {
        guard location.hasPreciseLocation, let fix = location.latest, fix.isUsableForNavigation() else { return nil }
        return fix
    }

    private var progress: Double? {
        live ? navigation.activeDistance : distance
    }

    private var driving: Bool { live || simulating }

    private var mapPose: RoutePose? {
        if !live { return simulating ? track.drivingPose(at: distance) : track.pose(at: distance) }
        if let progress { return track.drivingPose(at: progress) }
        return liveFix.map(RoutePose.live)
    }

    private var nextJunction: RouteResult.Junction? {
        guard let progress, !live || navigation.state == .onRoute else { return nil }
        return result.upcomingJunction(after: progress)
    }

    private var nextManeuver: RouteResult.Turn? {
        guard let progress, progress < track.length else { return nil }
        return result.nextManeuver(after: progress)
    }

    private var roadLabelLocation: CustomRoute.Point? {
        guard !rerouting, let progress, let maneuver = nextManeuver,
              !driving || maneuver.distance - progress <= 600 else { return nil }
        return track.pose(at: maneuver.distance).point
    }

    private var currentRoadLocation: CustomRoute.Point? {
        guard driving, !rerouting, let progress, progress < track.length else { return nil }
        if let section = result.roadSections?.first(where: {
            track.distances.indices.contains($0.startIndex) && track.distances.indices.contains($0.endIndex)
                && track.distances[$0.startIndex] <= progress && progress < track.distances[$0.endIndex]
        }) {
            let start = track.distances[section.startIndex]
            let end = track.distances[section.endIndex]
            return track.pose(at: start + min(30, (end - start) / 2)).point
        }
        let sample = (progress / 200).rounded(.down) * 200 + 20
        return track.pose(at: sample).point
    }

    var body: some View {
        TencentRoutePreview(route: result.route, points: result.points, pose: mapPose,
                            key: mapKey, nativeKey: nativeKey, session: mapSession, followsLocation: driving && !showsOverview,
                            headingUp: driving && !showsOverview, showsTraffic: showTraffic,
                            recenterToken: recenterCamera)
            .overlay(alignment: .bottomTrailing) {
                if driving { cameraControls }
            }
            .overlay(alignment: .topLeading) {
                if driving && !showsOverview { speedBadge }
            }
            .overlay(alignment: .trailing) {
                if driving, !showsOverview, let progress {
                    GeometryReader { geometry in
                        TripProgressRail(fraction: progress / max(1, track.length))
                            .frame(height: min(210, geometry.size.height * 0.52))
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
                            .padding(.trailing, 10)
                    }
                    .allowsHitTesting(false)
                }
            }
            .overlay(alignment: .bottom) {
                if driving, !showsOverview,
                   let road = currentRoadLocation.flatMap({ roadLabels[$0]?.street }) {
                    Text(road)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(.regularMaterial, in: Capsule())
                        .padding(.horizontal, 100)
                        .padding(.bottom, 18)
                        .accessibilityLabel("当前道路：\(road)")
                        .accessibilityIdentifier("currentRoad")
                        .allowsHitTesting(false)
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 7) {
                    maneuverCard
                    if driving, !rerouting, !showsOverview, let progress, progress < track.length {
                        junctionGuidance(at: progress, within: 180)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 7)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if driving { navigationFooter } else { routeCard }
            }
            .navigationTitle(live ? "驾车导航" : simulating ? "模拟导航" : "路线预览")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar(driving ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("返回", action: onBack) }
                ToolbarItem(placement: .topBarTrailing) { options(titled: false) }
            }
        .task(id: roadLabelLocation) { await loadRoadLabels(at: roadLabelLocation) }
        .task(id: currentRoadLocation) { await loadRoadLabels(at: currentRoadLocation) }
        .task(id: running) {
            guard running else { return }
            let clock = ContinuousClock()
            var previous = clock.now
            while !Task.isCancelled && running {
                do { try await clock.sleep(for: .milliseconds(40)) } catch { return }
                let now = clock.now
                let elapsed = previous.duration(to: now).components
                previous = now
                let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
                distance = min(track.length, distance + min(seconds, 0.25) * speed * simulationSpeedKPH / 3.6)
                if distance >= track.length {
                    running = false
                    speak("已到达路线终点")
                    return
                }
                if let turn = result.nextManeuver(after: distance), turn.distance - distance <= max(100, speed * 38),
                   turn.distance != lastTurnDistance {
                    lastTurnDistance = turn.distance
                    speak("\(Int(ceil(turn.distance - distance))) 米后\(turn.direction)")
                }
            }
        }
        .task(id: live) {
            guard live else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                if liveFix == nil { waitForNavigationFix() }
            }
        }
        .onReceive(location.$latest) { fix in
            guard live else { return }
            if let fix { receiveNavigationFix(fix) } else { waitForNavigationFix() }
        }
        .onChange(of: result.route.coordinates) { _, _ in
            navigation = LiveRouteNavigation()
            distance = 0
            if live, let fix = liveFix { receiveNavigationFix(fix) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                pause()
                if live, !backgroundNavigation { waitForNavigationFix() }
            }
        }
        .onReceive(RoadFenceStore.shared.$exitEvent.dropFirst()) { _ in
            guard live else { return }
            speak("已驶出本地路网覆盖范围，无法继续本地避让规划。")
        }
        .onChange(of: voice) { _, enabled in
            if !enabled { speech.stopSpeaking(at: .immediate) }
        }
        .onDisappear {
            pause()
            if live { location.stop() }
        }
    }

    private func receiveNavigationFix(_ fix: CurrentLocation.Fix) {
        guard location.hasPreciseLocation else { waitForNavigationFix(); return }
        let previous = navigation.state
        let text = navigation.update(fix, track: track, route: result,
                                     announceTurns: voice && !rerouting && scenePhase == .active)
        if let text, !rerouting {
            speak(text)
        } else if previous == .onRoute && navigation.state != .onRoute {
            speech.stopSpeaking(at: .immediate)
        }
        if navigation.state == .arrived { location.stop() }
    }

    private func waitForNavigationFix() {
        guard navigation.state != .arrived else { return }
        navigation.waitForFix()
        speech.stopSpeaking(at: .immediate)
    }

    private func loadRoadLabels(at point: CustomRoute.Point?) async {
        guard let point, roadLabels[point] == nil else { return }
        if let labels = try? await TencentRoadLabels.near(point, key: mapKey), !Task.isCancelled {
            roadLabels[point] = labels
        }
    }

    private var liveStatus: String {
        if navigation.state != .arrived, let message = location.message { return message }
        switch navigation.state {
        case .waiting: return "正在获取可靠的 GPS 位置…"
        case .offRoute: return "已偏离规划路线"
        case .arrived: return "已到达路线终点"
        case .onRoute: return "沿规划路线行驶"
        }
    }

    private func turnSymbol(_ direction: String) -> String {
        switch direction {
        case "掉头": return "arrow.uturn.backward"
        case "进入环岛": return "arrow.clockwise"
        case "直行": return "arrow.up"
        case "左转", "偏左转", "左后转", "靠左": return "arrow.turn.up.left"
        default: return "arrow.turn.up.right"
        }
    }

    @ViewBuilder
    private var drivingGuidance: some View {
        if rerouting {
            ProgressView("正在从当前位置重新规划…")
        } else if live {
            Text(liveStatus).font(.headline)
            if navigation.state == .arrived, let notice = result.destinationGapNotice {
                Text(notice).font(.footnote)
            } else if location.hasLocationAccess, !location.hasPreciseLocation {
                Button("本次使用精确位置") { location.requestPreciseLocation() }.font(.footnote)
            }
            if navigation.state != .arrived, location.canOpenSettings {
                Button("打开定位设置") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }.font(.footnote)
            }
        } else if simulating {
            Text(distance >= track.length ? "已到达路线终点" : "沿当前道路行驶").font(.headline)
        } else {
            Text("沿规划路线行驶").font(.headline)
        }
    }

    private var maneuverCard: some View {
        let labels = roadLabelLocation.flatMap { roadLabels[$0] }
        let tencentTitle = labels?.intersection ?? labels?.street
        let localTitle = nextManeuver?.roadName
        let roadTitle = tencentTitle ?? localTitle.flatMap { $0.isEmpty ? nil : $0 }
        return NavigationManeuverCard(roadTitle: roadTitle, showsTencentAttribution: tencentTitle != nil) {
            if !rerouting, let maneuver = nextManeuver, let progress {
                ManeuverInstruction(meters: maneuver.distance - progress, direction: maneuver.direction,
                                    symbol: turnSymbol(maneuver.direction))
            } else {
                drivingGuidance
            }
        }
    }

    private var cameraControls: some View {
        VStack(spacing: 0) {
            if !showsOverview {
                Button { showsOverview = true } label: {
                    Label("全览", systemImage: "point.topleft.down.to.point.bottomright.curvepath").frame(minWidth: 56, minHeight: 46)
                }
                .accessibilityLabel("全程概览")
                Divider().frame(width: 30)
            }
            Button {
                showsOverview = false
                recenterCamera += 1
            } label: {
                Label("跟车", systemImage: "location.north.line.fill").frame(minWidth: 56, minHeight: 46)
            }
            .accessibilityLabel("车头朝上")
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.plain)
        .foregroundStyle(NavigationPalette.accent)
        .font(.title3.weight(.semibold))
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 17))
        .shadow(color: .black.opacity(0.14), radius: 8, y: 3)
        .padding(12)
        .padding(.bottom, 16)
    }

    private var speedBadge: some View {
        let kph: Double?
        if live {
            kph = liveFix.flatMap { fix in
                guard fix.timestamp.timeIntervalSinceNow >= -15 else { return nil }
                return fix.speedMetersPerSecond.map { $0 * 3.6 }
            }
        } else {
            kph = running ? simulationSpeedKPH : 0
        }
        let displaySpeed = kph.map { Int($0.rounded()).formatted() } ?? "—"
        return VStack(spacing: 1) {
            Text(displaySpeed).font(.system(.title2, design: .rounded, weight: .bold).monospacedDigit())
            Text(live ? "km/h" : "模拟 km/h").font(.caption2.weight(.medium))
        }
        .foregroundStyle(NavigationPalette.accent)
        .padding(8)
        .frame(minWidth: 62, minHeight: 62)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 19))
        .overlay { RoundedRectangle(cornerRadius: 19).strokeBorder(NavigationPalette.accent.opacity(0.24)) }
        .shadow(color: .black.opacity(0.12), radius: 7, y: 3)
        .padding(12)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(live ? "车速" : "模拟车速") \(displaySpeed) 公里每小时")
        .accessibilityIdentifier("navigationSpeed")
        .allowsHitTesting(false)
    }

    private var navigationFooter: some View {
        VStack(spacing: 9) {
            if live, navigation.state == .offRoute, let fix = liveFix, !rerouting {
                Button("从当前位置重新规划") {
                    speech.stopSpeaking(at: .immediate)
                    onReroute(fix)
                }.buttonStyle(.bordered)
            }
            if let rerouteError { Text(rerouteError).font(.footnote).foregroundStyle(.red) }
            HStack(spacing: 12) {
                Button {
                    exitNavigation()
                } label: {
                    Image(systemName: "xmark")
                        .frame(width: 44, height: 44)
                        .background(Color.secondary.opacity(0.10), in: RoundedRectangle(cornerRadius: 14))
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("退出导航")
                tripEstimate
                    .frame(maxWidth: .infinity)
                options(titled: true)
                    .frame(minWidth: 48, minHeight: 44)
            }
            if simulating { simulationControl }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomCard())
    }

    private var tripEstimate: some View {
        let remaining = progress.map { max(0, track.length - $0) }
        let distanceLabel = remaining.map { meters -> String in
            if meters < 1_000 { return "\(Int(ceil(meters))) 米" }
            return "\((meters / 1_000).formatted(.number.precision(.fractionLength(1)))) 公里"
        }
        let seconds = progress.flatMap(track.timeRemaining(at:))
        return VStack(spacing: 4) {
            if let distanceLabel {
                Text(seconds.map { "\(distanceLabel) · \(Int(ceil($0 / 60))) 分" } ?? distanceLabel)
                    .font(.system(.title3, design: .rounded, weight: .bold).monospacedDigit())
                    .multilineTextAlignment(.center)
            } else {
                Text("等待行程进度").font(.subheadline)
            }
            if let seconds, seconds > 0 {
                Text("预计 \(Date.now.addingTimeInterval(seconds).formatted(.dateTime.hour().minute())) 到达")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("navigationTripEstimate")
    }

    private func exitNavigation() {
        pause()
        if live { location.stop() }
        live = false
        simulating = false
        showsOverview = false
        distance = 0
        lastTurnDistance = nil
        navigation = LiveRouteNavigation()
        if rerouting { onBack() }
    }

    private var simulationControl: some View {
        Button(running ? "暂停模拟" : distance >= track.length ? "再开一遍" :
               distance > 0 ? "继续模拟" : "模拟开车", systemImage: running ? "pause.fill" : "play.fill") {
            if running {
                pause()
            } else {
                if distance >= track.length { distance = 0; lastTurnDistance = nil }
                if !simulating { showsOverview = false }
                simulating = true
                running = true
            }
        }
        .buttonStyle(.bordered)
        .disabled(rerouting)
    }

    private var routeCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if alternatives.count == 2 {
                HStack(spacing: 10) {
                    ForEach(alternatives.indices, id: \.self) { index in
                        Button { onSelect(index) } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Label(index == 0 ? "推荐路线" : "方案 2",
                                      systemImage: selectedIndex == index ? "checkmark.circle.fill" : "circle")
                                    .font(.subheadline.weight(.semibold))
                                Text("约 \(max(1, Int(((alternatives[index].durationSeconds ?? 0) / 60).rounded()))) 分钟 · \(String(format: "%.1f", alternatives[index].distanceMeters / 1000)) 公里")
                                    .font(.caption)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                            .background(selectedIndex == index ? NavigationPalette.accent.opacity(0.14) : Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("routeOption\(index)")
                        .accessibilityAddTraits(selectedIndex == index ? .isSelected : [])
                        .disabled(rerouting)
                    }
                }
            } else {
                Text("当前找到 1 条通过避让复核的可用路线")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(result.route.originName + " → " + result.route.destinationName)
                .font(.subheadline.weight(.semibold)).lineLimit(2)
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if let seconds = result.durationSeconds {
                    Text("约 \(max(1, Int((seconds / 60).rounded()))) 分钟")
                        .font(.system(.title3, design: .rounded, weight: .bold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
                Text(String(format: "%.2f 公里", result.distanceMeters / 1000))
                if result.needsReview {
                    Text(result.blockerCount > 0 ? "\(result.blockerCount) 个待避让点" : "路线待复核")
                        .foregroundStyle(.orange)
                } else {
                    Text("已通过避让复核").foregroundStyle(.green)
                }
            }.font(.footnote).foregroundStyle(.secondary)
            if let progress { junctionGuidance(at: progress, within: 350) }
            if let notice = result.originGapNotice {
                Label(notice, systemImage: "point.bottomleft.forward.to.point.topright.scurvepath")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let notice = result.destinationGapNotice {
                Label(notice, systemImage: "mappin.and.ellipse")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            HStack {
                Button("开始导航", systemImage: "location.fill") {
                    live = true
                    showsOverview = false
                    navigation = LiveRouteNavigation()
                    location.locate(forNavigation: true, continueInBackground: backgroundNavigation)
                    if let fix = liveFix { receiveNavigationFix(fix) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(rerouting)
                Spacer()
                simulationControl
            }

        }
        .padding(16)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomCard())
    }

    @ViewBuilder
    private func junctionGuidance(at progress: Double, within meters: Double) -> some View {
        let upcoming = (progress + 5)...(progress + meters)
        let junction = nextJunction.flatMap { junction -> RouteResult.Junction? in
            guard upcoming.contains(junction.distance) else { return nil }
            if driving, let maneuver = nextManeuver {
                // Keep the branch strip tied to the same maneuver as the main arrow.
                guard abs(junction.distance - maneuver.distance) <= 20,
                      junction.branches.first(where: \.selected)?.direction == maneuver.direction else { return nil }
            }
            return junction
        }
        let signal = result.trafficSignals?.first(where: upcoming.contains)
        if junction != nil || signal != nil {
            VStack(alignment: .leading, spacing: 5) {
                if let junction {
                    Text("前方 \(Int(ceil(junction.distance - progress))) 米路口 · \(junction.branches.count) 条可驶出道路")
                        .font(.footnote.weight(.medium))
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 4) {
                            ForEach(Array(junction.branches.enumerated()), id: \.offset) { _, branch in
                                Label(branch.direction, systemImage: turnSymbol(branch.direction))
                                    .font(.footnote.weight(branch.selected ? .bold : .medium))
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 6)
                                    .foregroundStyle(branch.selected ? Color.white : .secondary)
                                    .background(branch.selected ? NavigationPalette.accent : Color.secondary.opacity(0.09),
                                                in: RoundedRectangle(cornerRadius: 9))
                                    .accessibilityAddTraits(branch.selected ? .isSelected : [])
                            }
                        }
                        if let selected = junction.branches.first(where: \.selected) {
                            Label("本路线\(selected.direction)", systemImage: turnSymbol(selected.direction))
                                .font(.footnote.bold())
                        }
                    }
                }
                if let signal {
                    Label("前方 \(Int(ceil(signal - progress))) 米有信号灯", systemImage: "trafficlight.fill")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, driving ? 12 : 0)
            .padding(.vertical, driving ? 8 : 0)
            .background {
                if driving { RoundedRectangle(cornerRadius: 15).fill(.regularMaterial) }
            }
        }
    }

    private func options(titled: Bool) -> some View {
        Menu {
            Picker("模拟速度", selection: $speed) {
                Text("1 倍").tag(1.0)
                Text("5 倍").tag(5.0)
                Text("15 倍").tag(15.0)
            }
            Toggle("语音播报", isOn: $voice)
            Toggle("腾讯实时路况", isOn: $showTraffic)
            if !result.points.isEmpty {
                Button("点位复核 · \(result.blockerCount) 个需避让点") { showingPoints = true }
            }
            if let data = try? JSONEncoder().encode(result.route) {
                ShareLink(item: RouteDocument(data: data), preview: SharePreview("SmartMap 路线 JSON")) {
                    Label("导出路线 JSON", systemImage: "square.and.arrow.up")
                }
            }
        } label: {
            if titled {
                Image(systemName: "slider.horizontal.3")
                    .frame(width: 44, height: 44)
                    .background(Color.secondary.opacity(0.10), in: RoundedRectangle(cornerRadius: 14))
                    .accessibilityLabel("导航设置")
            } else {
                Label("路线选项", systemImage: "ellipsis.circle")
            }
        }
        .sheet(isPresented: $showingPoints) {
            NavigationStack {
                List(Array(result.points.enumerated()), id: \.offset) { _, point in
                    Text("\(point.matched ? "待避让" : "供复核") · \(point.name ?? "点位")")
                }.navigationTitle("点位复核")
            }
        }
    }

    private func pause() {
        running = false
        speech.stopSpeaking(at: .immediate)
    }

    private func speak(_ text: String) {
        guard voice, scenePhase == .active else { return }
        speech.stopSpeaking(at: .immediate)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "zh-CN")
        speech.speak(utterance)
    }
}

private enum NavigationPalette {
    static let accent = Color(red: 0.00, green: 0.39, blue: 0.47)
    static let destination = Color(red: 0.76, green: 0.26, blue: 0.18)
    static let ink = Color(red: 0.04, green: 0.13, blue: 0.17)
    static let mint = Color(red: 0.63, green: 0.94, blue: 0.84)
}

private struct MapBottomCard: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 23)
        content
            .frame(maxWidth: .infinity)
            .background(.regularMaterial, in: shape)
            .overlay { shape.strokeBorder(Color.primary.opacity(0.08)) }
            .shadow(color: .black.opacity(0.14), radius: 11, y: 3)
            .padding(.horizontal, 10)
            .padding(.bottom, 5)
    }
}

private struct TripProgressRail: View {
    let fraction: Double

    var body: some View {
        let progress = min(1, max(0, fraction))
        GeometryReader { geometry in
            let length = max(1, geometry.size.height - 20)
            ZStack(alignment: .bottom) {
                Capsule().fill(.secondary.opacity(0.23)).frame(width: 5, height: length)
                Capsule().fill(NavigationPalette.accent).frame(width: 5, height: length * progress)
                Circle().fill(NavigationPalette.accent)
                    .overlay { Circle().strokeBorder(.white, lineWidth: 2) }
                    .frame(width: 12, height: 12)
                    .offset(y: 6 - length * progress)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: 19)
        .background(.regularMaterial, in: Capsule())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("路线进度")
        .accessibilityValue(progress.formatted(.percent.precision(.fractionLength(0))))
        .accessibilityIdentifier("navigationProgress")
    }
}

private struct NavigationManeuverCard<Instruction: View>: View {
    let roadTitle: String?
    let showsTencentAttribution: Bool
    @ViewBuilder let instruction: Instruction
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 21)
        VStack(alignment: .leading, spacing: 9) {
            instruction
            if let roadTitle {
                Rectangle()
                    .fill(.white.opacity(0.16))
                    .frame(height: 1)
                    .accessibilityHidden(true)
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
                layout {
                    Label(roadTitle, systemImage: "signpost.right.fill")
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(.white)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier(showsTencentAttribution ? "tencentRoadLabel" : "localRoadLabel")
                    if showsTencentAttribution {
                        Text("腾讯地图")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.white.opacity(0.72))
                            .fixedSize()
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .foregroundStyle(.white)
        .tint(NavigationPalette.mint)
        .environment(\.colorScheme, .dark)
        .background {
            shape.fill(LinearGradient(colors: [
                Color(red: 0.08, green: 0.24, blue: 0.29), NavigationPalette.ink
            ], startPoint: .topLeading, endPoint: .bottomTrailing))
        }
        .overlay { shape.strokeBorder(.white.opacity(0.14), lineWidth: 1) }
        .shadow(color: .black.opacity(0.18), radius: 12, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("maneuverCard")
    }
}

private struct ManeuverInstruction: View {
    let meters: Double
    let direction: String
    let symbol: String
    @ScaledMetric(relativeTo: .largeTitle) private var numberSize = 42.0
    @ScaledMetric(relativeTo: .title) private var arrowSize = 36.0

    private var distance: String {
        if meters < 1_000 { return Int(ceil(meters)).formatted() }
        return (meters / 1_000).formatted(.number.precision(.fractionLength(0...1)))
    }

    private var unit: String { meters < 1_000 ? "米" : "公里" }

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            Image(systemName: symbol)
                .font(.system(size: min(arrowSize, 62), weight: .bold))
                .foregroundStyle(NavigationPalette.mint)
                .frame(width: min(arrowSize + 24, 84), height: min(arrowSize + 24, 84))
                .background(NavigationPalette.mint.opacity(0.13), in: RoundedRectangle(cornerRadius: 14))
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(distance)
                        .font(.system(size: numberSize, weight: .bold, design: .rounded).monospacedDigit())
                        .lineLimit(1)
                        .minimumScaleFactor(0.65)
                    Text(unit)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.80))
                        .fixedSize()
                }
                Text(direction)
                    .font(.title3.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("前方 \(distance) \(unit)\(direction)")
        .accessibilityIdentifier("navigationInstruction")
    }
}

private struct RouteDocument: Transferable {
    let data: Data

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .json) { $0.data }
            .suggestedFileName("smartmap-route")
    }
}
