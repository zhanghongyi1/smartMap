import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RouteScreen: View {
    private enum EndpointField { case origin, destination }
    private struct RecentDestination: Codable, Hashable {
        let name: String
        let point: CustomRoute.Point
    }

    @FocusState private var originFocused: Bool
    @StateObject private var placeSearch = PlaceSearchModel()
    @State private var originSearchRetry = 0
    @StateObject private var location = CurrentLocation()
    @StateObject private var mapSession = TencentMapSession()
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var usingLiveOrigin = false
    @State private var liveOriginFix: CurrentLocation.Fix?
    @State private var waitingToPlan = false
    @State private var planRevision = 0
    @State private var plannedLiveOrigin: CustomRoute.Point?
    @State private var departure: RecentDestination?
    @State private var returning = false
    @State private var isReturnRoute = false
    @State private var showingFavorites = false
    @State private var favorites: [RouteRepository.Favorite] = []
    @State private var favoriteMessage: String?

    private var currentOriginFix: CurrentLocation.Fix? {
        guard location.hasPreciseLocation, let fix = location.latest, fix.isUsableForNavigation() else { return nil }
        return fix
    }
    // Coordinates survive endpoint swaps independently of their display labels.
    @State private var originCoordinate: CustomRoute.Point?
    @State private var destinationCoordinate: CustomRoute.Point?
    @State private var locateCameraRequest = 0
#if targetEnvironment(simulator)
    @State private var origin = "北京市联想全球总部"
    @State private var destination = "北京市龙跃苑四区"
#else
    @State private var origin = ""
    @State private var destination = ""
#endif
    @State private var markerHeading: DirectionReading?
    @AppStorage("smartmap.recentDestinations") private var recentDestinationData = Data()
    @State private var showingRecentDestinations = false
    @State private var historySearchText = ""
    @State private var historySearchRetry = 0
    @StateObject private var historySearch = PlaceSearchModel()
    @State private var historySearchFocused = false
    @State private var pickedPoint: CustomRoute.Point?
    @State private var showingMapPick = false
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
    @State private var cameraRefreshTask: Task<Void, Never>?
    @State private var cameraRefreshStatus: String?
    @State private var interactionStatus: String?

    private var tencentServiceKey: String {
        (Bundle.main.object(forInfoDictionaryKey: "TencentWebServiceKey") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var nativeMapKey: String {
        let value = nativeMapOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        if !value.isEmpty { return value }
        let configured = Bundle.main.object(forInfoDictionaryKey: "TencentIOSKey") as? String ?? ""
        return configured.isEmpty ? tencentServiceKey : configured
    }

    private static let coordinatePattern = #"^\s*[+-]?\d+(?:\.\d+)?\s*[,，]\s*[+-]?\d+(?:\.\d+)?\s*$"#
    private static let recentDestinationLimit = 50

    private var recentDestinations: [RecentDestination] {
        uniqueDestinations((try? JSONDecoder().decode([RecentDestination].self, from: recentDestinationData)) ?? [])
    }

    private func uniqueDestinations(_ places: [RecentDestination]) -> [RecentDestination] {
        var coordinates = Set<String>()
        return places.filter { coordinates.insert($0.point.destinationCoordinateKey).inserted }
    }

    private func rememberDestination(_ place: RecentDestination) {
        let updated = Array(uniqueDestinations([place] + recentDestinations).prefix(Self.recentDestinationLimit))
        if let data = try? JSONEncoder().encode(updated) {
            recentDestinationData = data
        }
    }

    private func setEndpoint(_ field: EndpointField, name: String, point: CustomRoute.Point) {
        if field == .origin {
            setManualOrigin(name)
            originCoordinate = point
        } else {
            destination = name
            destinationCoordinate = point
        }
        originFocused = false
        error = nil
    }

    private func needsAddress(_ name: String) -> Bool {
        name == "当前位置" || name == "地图选点"
    }

    private var pendingLocationAddresses: Set<CustomRoute.Point> {
        Set([needsAddress(origin) ? originCoordinate : nil,
             needsAddress(destination) ? destinationCoordinate : nil].compactMap { $0 })
    }

    private var suggestionQuery: String? {
        guard result == nil, task == nil, !waitingToPlan, originFocused,
              originCoordinate == nil, liveOriginFix == nil else { return nil }
        let keyword = origin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty,
              keyword.range(of: Self.coordinatePattern, options: .regularExpression) == nil else { return nil }
        return keyword
    }

    private var canPlan: Bool {
        updateTask == nil && !waitingToPlan && suggestionQuery == nil &&
            (usingLiveOrigin || !origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) &&
            !destination.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        updateBlocking(NavigationStack {
            if let result {
                let choices = result.alternatives.flatMap { $0.isEmpty ? nil : $0 } ?? [result]
                let selected = min(selectedRouteIndex, choices.count - 1)
                let displayed = choices[selected]
                RouteOverview(result: displayed, revision: planRevision, alternatives: choices, selectedIndex: selected,
                              onSelect: { selectedRouteIndex = $0 }, mapKey: tencentServiceKey, nativeKey: nativeMapKey, mapSession: mapSession,
                              location: location, cameraMarkers: [],
                              backgroundNavigation: backgroundNavigation,
                              plannedLiveOrigin: plannedLiveOrigin, rerouting: task != nil, rerouteError: error,
                              returning: returning,
                              onSaveFavorite: { saveFavorite(displayed) },
                              onChooseExit: {
                                  guard task == nil else { return }
                                  if let end = displayed.destinationCoordinate ?? displayed.route.coordinates.last {
                                      setEndpoint(.destination, name: displayed.route.destinationName, point: end)
                                  }
                                  self.result = nil
                                  departure = nil
                                  isReturnRoute = false
                                  plannedLiveOrigin = nil
                                  setManualOrigin("")
                                  originFocused = true
                                  interactionStatus = "请选择车行门或车库出口，目的地已保留"
                              },
                              onReturn: departure == nil || isReturnRoute ? nil : { fix, simulated in
                                  planReturn(displayed, from: fix, simulated: simulated)
                              },
                              onReroute: { reroute(displayed, from: $0) }) {
                    task?.cancel()
                    error = nil
                    if !displayed.isVerifiedLocalRoute,
                       let start = displayed.route.coordinates.first,
                       let end = displayed.route.coordinates.last {
                        setEndpoint(.origin, name: displayed.route.originName, point: start)
                        setEndpoint(.destination, name: displayed.route.destinationName, point: end)
                    }
                    self.result = nil
                    departure = nil
                    isReturnRoute = false
                    plannedLiveOrigin = nil
                }
            } else {
                TencentRoutePreview(route: nil, pose: location.latest.map { fix in
                                        let direction = DirectionReading.forMarker(fix, phone: markerHeading)
                                        return RoutePose.marker(at: fix.point, heading: direction?.degrees)
                                    },
                                    key: tencentServiceKey, nativeKey: nativeMapKey, session: mapSession,
                                    followsLocation: location.wantsTracking,
                                    recenterToken: locateCameraRequest, extendsUnderSafeArea: true,
                                    onPick: { point in
                                        guard task == nil, !waitingToPlan else { return }
                                        originFocused = false
                                        pickedPoint = point
                                        showingMapPick = true
                                    })
                    .overlay(alignment: .bottom) {
                        VStack(spacing: 8) {
                            HStack(alignment: .bottom, spacing: 10) {
                                homeNotice
                                Spacer(minLength: 0)
                                Button(action: useCurrentOrigin) {
                                    Image(systemName: "location.fill").modifier(MapControlLayout())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("使用当前位置")
                                .accessibilityIdentifier("useCurrentLocation")
                                .disabled(task != nil || waitingToPlan)
                            }
                            .padding(.horizontal, 14)
                            searchCard
                        }
                    }
                    .overlay(alignment: .topLeading) {
                        VStack(alignment: .leading, spacing: 8) {
                            Button {
                                originFocused = false
                                showingSettings = true
                            } label: {
                                Image(systemName: "gearshape").modifier(MapControlLayout())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("设置")
                            if location.sensors.active { DirectionBadge(location: location) }
                        }
                        .padding(14)
                    }
                    .toolbar(.hidden, for: .navigationBar)
            }
        })
        .confirmationDialog("地图选点", isPresented: $showingMapPick, titleVisibility: .visible, presenting: pickedPoint) { point in
            Button("设为起点") { setEndpoint(.origin, name: "地图选点", point: point) }
            Button("设为终点") {
                setEndpoint(.destination, name: "地图选点", point: point)
                interactionStatus = "已将地图选点设为目的地"
            }
        }
        .sheet(isPresented: $showingSettings) { updateBlocking(settings) }
        .sheet(isPresented: $showingFavorites) { updateBlocking(favoriteRoutesSheet) }
        .alert("常用路线", isPresented: Binding(
            get: { favoriteMessage != nil },
            set: { if !$0 { favoriteMessage = nil } }
        )) {
            Button("好") { favoriteMessage = nil }
        } message: {
            Text(favoriteMessage ?? "")
        }
        .fullScreenCover(isPresented: $showingRecentDestinations) { updateBlocking(recentDestinationSheet) }
        .task(id: SuggestionRequest(query: suggestionQuery, retry: originSearchRetry)) { [query = suggestionQuery] in
            await placeSearch.load(query, key: tencentServiceKey) { query == suggestionQuery }
        }
        .onReceive(location.sensors.$phone) { heading in
            if result == nil && location.latest?.motion == nil { markerHeading = heading }
        }
        .onReceive(location.$latest) { fix in
            if let fix { RoadFenceStore.shared.receive(fix) }
            guard usingLiveOrigin, result == nil, task == nil else { return }
            if let fix {
                acceptCurrentOrigin(fix)
                if waitingToPlan, location.hasPreciseLocation, fix.isUsableForNavigation() {
                    waitingToPlan = false
                    plan(from: fix)
                }
            } else if liveOriginFix != nil {
                liveOriginFix = nil
                originCoordinate = nil
                origin = ""
            }
        }
        .task(id: waitingToPlan) {
            guard waitingToPlan else { return }
            do { try await Task.sleep(for: .seconds(12)) } catch { return }
            guard waitingToPlan, !Task.isCancelled else { return }
            waitingToPlan = false
            error = "暂未获取到精确定位，请重试或手动填写起点。"
        }
        .task(id: pendingLocationAddresses) { [points = pendingLocationAddresses] in
            for point in points {
                guard !Task.isCancelled else { return }
                guard let address = try? await TencentRoadLabels.near(point, key: tencentServiceKey).address,
                      !Task.isCancelled,
                      address.range(of: Self.coordinatePattern, options: .regularExpression) == nil else { continue }
                // The coordinate may belong to a different field after an endpoint swap.
                if originCoordinate == point, needsAddress(origin) { origin = address }
                if destinationCoordinate == point, needsAddress(destination) { destination = address }
            }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            location.setForeground(phase == .active)
        }
    }

    private func useCurrentOrigin() {
        interactionStatus = nil
        originFocused = false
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
        usingLiveOrigin = false
        originCoordinate = nil
        liveOriginFix = nil
        origin = text
    }

    private func selectOrigin(_ place: TencentPlaceSuggestion) {
        guard let point = place.point else { return }
        setEndpoint(.origin, name: place.title, point: point)
    }

    @ViewBuilder
    private func suggestionList(for query: String) -> some View {
        if placeSearch.loadedQuery != query {
            ProgressView("正在搜索地点…").font(.footnote)
        } else if placeSearch.suggestions.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text(placeSearch.searchNotice ?? "未找到匹配地点")
                    .font(.footnote).foregroundStyle(.secondary)
                HStack {
                    if placeSearch.searchNotice != nil && !tencentServiceKey.isEmpty {
                        Button("重试") { originSearchRetry += 1 }
                    }
                    Button("使用输入地址") { originFocused = false }
                }.font(.footnote)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let notice = placeSearch.searchNotice {
                        Text(notice).font(.footnote).foregroundStyle(.secondary)
                    }
                    ForEach(placeSearch.suggestions) { place in
                        Button { selectOrigin(place) } label: {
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
                    Button("使用输入地址") { originFocused = false }
                        .frame(minHeight: 44)
                }
            }
            .frame(maxHeight: 158)
            .accessibilityIdentifier("tencentPlaceSuggestions")
        }
    }

    @ViewBuilder
    private var homeShortcuts: some View {
        Button(action: showFavorites) {
            Label("常用路线", systemImage: "star").frame(minHeight: 44)
        }
        Button { presentDestinationSearch(initialText: "", autofocus: false) } label: {
            Label("最近目的地", systemImage: "clock.arrow.circlepath").frame(minHeight: 44)
        }
        if mapConsent && mapSession.status == .ready {
            Text("长按地图选点").foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var homeNotice: some View {
        if suggestionQuery == nil && task == nil && !waitingToPlan,
           error != nil || (usingLiveOrigin && location.isLocating && liveOriginFix == nil) ||
           location.message != nil || interactionStatus != nil ||
           cameraRefreshStatus != nil {
            VStack(alignment: .leading, spacing: 5) {
                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.red)
                    if error.contains("终点距本地可接入道路") || error.contains("终点附近缺少可接入道路") {
                        Button("搜索停车场或入口") {
                            presentDestinationSearch(initialText: destination + " 停车场")
                        }
                    }
                } else if usingLiveOrigin, location.isLocating, liveOriginFix == nil {
                    ProgressView("正在获取位置…")
                } else if let message = location.message {
                    Text(message)
                    if usingLiveOrigin, location.hasLocationAccess, !location.hasPreciseLocation {
                        Button("本次使用精确位置") { location.requestPreciseLocation() }
                    }
                    if location.canOpenSettings {
                        Button("打开定位设置") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                    }
                } else if let interactionStatus {
                    Label(interactionStatus, systemImage: "info.circle")
                } else if let cameraRefreshStatus {
                    Text(cameraRefreshStatus.components(separatedBy: "\n")[0])
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(10)
            .background(Color(uiColor: .systemBackground), in: RoundedRectangle(cornerRadius: 12))
        }
    }

    private var searchCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                VStack(spacing: 0) {
                    HStack(spacing: 10) {
                        Image(systemName: "circle.inset.filled").foregroundStyle(NavigationPalette.accent)
                            .accessibilityHidden(true)
                        TextField("起点", text: Binding(get: { origin }, set: setManualOrigin))
                            .frame(minHeight: 44)
                            .focused($originFocused)
                            .accessibilityIdentifier("origin")
                    }
                    Divider()
                    HStack(spacing: 10) {
                        Image(systemName: "mappin.circle.fill").foregroundStyle(NavigationPalette.destination)
                            .accessibilityHidden(true)
                        Button(action: openDestinationSearch) {
                            Text(destination.isEmpty ? "搜索目的地" : destination)
                                .foregroundStyle(destination.isEmpty ? .secondary : .primary)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("搜索目的地")
                        .accessibilityValue(destination)
                        .accessibilityIdentifier("destination")
                        if !destination.isEmpty {
                            Button {
                                destination = ""
                                destinationCoordinate = nil
                                error = nil
                                openDestinationSearch()
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                                    .frame(minWidth: 44, minHeight: 44)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清空目的地")
                        }
                    }
                }
                .font(.body)
                Button("交换起终点", systemImage: "arrow.up.arrow.down") {
                    let previous = origin
                    let previousCoordinate = originCoordinate ?? liveOriginFix?.point
                    let nextCoordinate = destinationCoordinate
                    setManualOrigin(destination)
                    originCoordinate = nextCoordinate
                    destination = previous
                    destinationCoordinate = previousCoordinate
                    originFocused = false
                }
                .labelStyle(.iconOnly)
                .font(.title2.weight(.semibold))
                .frame(minWidth: 52, minHeight: 52)
                .background(NavigationPalette.controlFill, in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
            }
            .disabled(waitingToPlan || task != nil)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .background(NavigationPalette.controlFill, in: RoundedRectangle(cornerRadius: 15))
            .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(Color(uiColor: .separator)) }
            if let suggestionQuery {
                suggestionList(for: suggestionQuery)
                    .frame(height: 158, alignment: .topLeading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if suggestionQuery == nil {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) { homeShortcuts }
                    VStack(alignment: .leading, spacing: 0) { homeShortcuts }
                }
                .font(.footnote.weight(.medium))
                .disabled(task != nil || waitingToPlan)
            }
            if task != nil || waitingToPlan {
                HStack {
                    ProgressView(waitingToPlan ? "正在获取起点…" : "正在规划并复核路线…")
                        .font(.subheadline)
                        .accessibilityIdentifier("routePlanningProgress")
                    Spacer()
                    Button("取消规划", role: .cancel) {
                        waitingToPlan = false
                        task?.cancel()
                        interactionStatus = "已取消路线规划"
                    }
                }
                .frame(minHeight: 44)
            } else {
                HStack {
                    Button(action: plan) {
                        Text("规划避让路线")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(canPlan ? NavigationPalette.onAccent : Color.secondary)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(canPlan ? NavigationPalette.accent : NavigationPalette.controlFill,
                                        in: RoundedRectangle(cornerRadius: 14))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("planRoute")
                }
                .disabled(!canPlan)
            }
        }
        .padding(16)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomControlsLayout())
    }

    private func showFavorites() {
        do {
            favorites = try RouteRepository.loadFavorites()
            showingFavorites = true
        } catch {
            favoriteMessage = "无法读取常用路线。"
        }
    }

    private func saveFavorite(_ result: RouteResult) {
        guard result.isVerifiedLocalRoute,
              let start = result.originCoordinate ?? plannedLiveOrigin ?? originCoordinate ?? result.route.coordinates.first else { return }
        var selected = result
        selected.alternatives = nil
        let favorite = RouteRepository.Favorite(departure: start, route: selected, savedAt: .now)
        do {
            let existing = try RouteRepository.loadFavorites()
            try RouteRepository.saveFavorites([favorite] + existing.filter { $0.id != favorite.id })
            favoriteMessage = existing.contains { $0.id == favorite.id } ? "已更新常用路线。" : "已加入常用路线。"
        } catch {
            favoriteMessage = "常用路线保存失败，请重试。"
        }
    }

    private var favoriteRoutesSheet: some View {
        AppSheet(title: "常用路线", closeTitle: "完成", onClose: { showingFavorites = false }) {
            List {
                if favorites.isEmpty {
                    ContentUnavailableView("暂无常用路线", systemImage: "star",
                                           description: Text("可在路线预览中加入常用路线。"))
                }
                ForEach(favorites) { favorite in
                    Button { openFavorite(favorite) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "point.topleft.down.to.point.bottomright.curvepath")
                                .foregroundStyle(NavigationPalette.accent)
                                .frame(width: 36, height: 36)
                                .background(NavigationPalette.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(favorite.route.route.destinationName).font(.headline)
                                Text("从 \(favorite.route.route.originName) 出发")
                                Text("\((favorite.route.distanceMeters / 1_000).formatted(.number.precision(.fractionLength(1)))) 公里 · \(favorite.savedAt.formatted(date: .abbreviated, time: .omitted))")
                                .foregroundStyle(.secondary)
                            }
                            .font(.footnote)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .foregroundStyle(.primary)
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                    }
                }
                .onDelete { offsets in
                    var updated = favorites
                    updated.remove(atOffsets: offsets)
                    do {
                        try RouteRepository.saveFavorites(updated)
                        favorites = updated
                    } catch {
                        favoriteMessage = "常用路线删除失败，请重试。"
                    }
                }
            }
            .listStyle(.insetGrouped)
        }
    }

    private func openFavorite(_ favorite: RouteRepository.Favorite) {
        let saved = favorite.route
        guard saved.isVerifiedLocalRoute,
              let end = saved.destinationCoordinate ?? saved.route.coordinates.last else { return }
        setEndpoint(.origin, name: saved.route.originName, point: favorite.departure)
        setEndpoint(.destination, name: saved.route.destinationName, point: end)
        departure = .init(name: saved.route.originName, point: favorite.departure)
        plannedLiveOrigin = favorite.departure
        isReturnRoute = false
        selectedRouteIndex = 0
        showingFavorites = false
        // Always replan using the current point set and road network, including old favorites.
        requestRoute(from: favorite.departure.routeInput, to: end.routeInput, originMotion: nil,
                     originName: saved.route.originName, destinationName: saved.route.destinationName,
                     preferredPath: saved.route.coordinates)
    }

    private func openDestinationSearch() {
        presentDestinationSearch(initialText: destination)
    }

    private func presentDestinationSearch(initialText: String, autofocus: Bool = true) {
        originFocused = false
        interactionStatus = nil
        historySearchFocused = autofocus
        historySearchText = initialText
        showingRecentDestinations = true
    }

    private var historySearchQuery: String? {
        let keyword = historySearchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty,
              keyword.range(of: Self.coordinatePattern, options: .regularExpression) == nil else { return nil }
        return keyword
    }

    private var recentDestinationSheet: some View {
        let keyword = historySearchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let history = recentDestinations.filter { keyword.isEmpty || $0.name.localizedStandardContains(keyword) }
        let query = historySearchQuery
        return AppSheet(title: "搜索目的地", closeTitle: "返回", onClose: { showingRecentDestinations = false }) {
            VStack(spacing: 12) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    DestinationSearchInput(text: $historySearchText, requestsFocus: historySearchFocused) {
                        searchFromHistory(historySearchText.trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                    .frame(minHeight: 44)
                    Button { searchFromHistory(keyword) } label: {
                        Text("搜索").fontWeight(.semibold)
                            .foregroundStyle(keyword.isEmpty ? Color.secondary : NavigationPalette.onAccent)
                            .frame(minWidth: 44, minHeight: 36)
                            .padding(.horizontal, 6)
                            .background(keyword.isEmpty ? Color.clear : NavigationPalette.accent,
                                        in: RoundedRectangle(cornerRadius: 10))
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(keyword.isEmpty)
                }
                .padding(.horizontal, 12)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14))
                .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(uiColor: .separator)) }
                .fixedSize(horizontal: false, vertical: true)
                ScrollView {
                    LazyVStack(spacing: 0) {
                        Text(query == nil ? "最近目的地" : "搜索结果")
                            .font(.headline)
                            .accessibilityAddTraits(.isHeader)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                        if let query {
                            if historySearch.loadedQuery != query {
                                ProgressView("正在搜索…").font(.footnote).padding(12)
                            } else if historySearch.suggestions.isEmpty {
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(historySearch.searchNotice ?? "未找到匹配地点")
                                        .font(.headline)
                                    Text("可补充区县、道路门牌，或搜索附近的入口、停车场。")
                                        .font(.footnote).foregroundStyle(.secondary)
                                    if mapConsent && mapSession.status == .ready {
                                        Button("返回地图长按选点", systemImage: "mappin.and.ellipse") {
                                            showingRecentDestinations = false
                                        }
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                            } else {
                                if let notice = historySearch.searchNotice {
                                    Text(notice).font(.footnote).foregroundStyle(.secondary).padding(8)
                                }
                                ForEach(historySearch.suggestions) { place in
                                    if let point = place.point {
                                        destinationHistoryRow(name: place.title, detail: place.address, point: point)
                                    }
                                }
                            }
                            if historySearch.loadedQuery != query || historySearch.suggestions.isEmpty {
                                ForEach(history.prefix(4), id: \.self) { place in
                                    destinationHistoryRow(name: place.name, detail: "最近使用", point: place.point)
                                }
                            }
                            if historySearch.loadedQuery == query {
                                Button("使用输入地址") { useHistorySearchAddress(query) }
                                    .frame(minHeight: 48)
                            }
                        } else if history.isEmpty {
                            Text(keyword.isEmpty ? "暂无最近目的地" : "没有匹配的历史目的地")
                                .foregroundStyle(.secondary).padding()
                        } else {
                            ForEach(history, id: \.self) { place in
                                destinationHistoryRow(name: place.name, point: place.point)
                            }
                            if keyword.isEmpty {
                                Button("清空最近目的地", role: .destructive) { recentDestinationData = Data() }
                                    .frame(minHeight: 48)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
                }
                .scrollDismissesKeyboard(.interactively)
                .defaultScrollAnchor(.top)
            }
            .padding(12)
            .background(Color(uiColor: .systemGroupedBackground))
        }
        .task(id: SuggestionRequest(query: query, retry: historySearchRetry)) {
            await historySearch.load(query, key: tencentServiceKey) { query == historySearchQuery }
        }
    }

    private struct SuggestionRequest: Equatable {
        let query: String?
        let retry: Int
    }

    private func searchFromHistory(_ keyword: String) {
        guard !keyword.isEmpty else { return }
        historySearchFocused = false
        if keyword.range(of: Self.coordinatePattern, options: .regularExpression) != nil {
            useHistorySearchAddress(keyword)
        } else if historySearch.loadedQuery == historySearchQuery,
                  historySearch.suggestions.isEmpty || historySearch.searchNotice != nil {
            historySearchRetry += 1
        }
    }

    private func useHistorySearchAddress(_ address: String) {
        destinationCoordinate = nil
        destination = address
        interactionStatus = "已保留输入的目的地地址"
        error = nil
        showingRecentDestinations = false
    }

    private func destinationHistoryRow(name: String, detail: String? = nil, point: CustomRoute.Point) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    selectHistoryDestination(name, point: point, planNow: false)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "mappin.circle")
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(name).font(.body.weight(.medium))
                            if let detail, !detail.isEmpty {
                                Text(detail).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 58)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("destinationSearchResult")
                Button {
                    selectHistoryDestination(name, point: point, planNow: true)
                } label: {
                    VStack(spacing: 3) {
                        Image(systemName: "arrow.turn.up.right")
                            .font(.subheadline.weight(.semibold))
                            .frame(width: 30, height: 30)
                        Text("到这去").font(.caption2)
                    }
                    .frame(minWidth: 54, minHeight: 54)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(NavigationPalette.accent)
                .accessibilityLabel("到这去，\(name)")
            }
            .padding(.horizontal, 12)
            Divider().padding(.leading, 40)
        }
    }

    private func selectHistoryDestination(_ name: String, point: CustomRoute.Point, planNow: Bool) {
        setEndpoint(.destination, name: name, point: point)
        interactionStatus = "已选择目的地"
        showingRecentDestinations = false
        if planNow && canPlan { plan() }
    }

    private var settings: some View {
        AppSheet(title: "设置", closeTitle: "完成", onClose: { showingSettings = false }) {
            Form {
                Section("定位与导航") {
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
                NavigationVoiceSettings()
                Section("地图显示") {
                    DisclosureGroup("腾讯地图 iOS Key") {
                        SecureField("替换腾讯 iOS Key", text: $nativeMapOverride)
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
                    Link("Overture Maps Foundation · ODbL 1.0",
                         destination: URL(string: "https://docs.overturemaps.org/attribution/")!)
                        .font(.footnote)
                    Button("下载起终点周边路网", systemImage: "arrow.down.circle", action: updateRoadData)
                        .disabled(task != nil || location.isLocating)
                    if let updateStatus {
                        Text(updateStatus).font(.footnote).foregroundStyle(.secondary)
                    }
                    Link("路网 © OpenStreetMap 贡献者",
                         destination: URL(string: "https://www.openstreetmap.org/copyright")!)
                        .font(.footnote)
                }
                Section("避让点位") {
                    Button("更新避让点位", systemImage: "arrow.clockwise", action: refreshCameraData)
                    if let cameraRefreshStatus {
                        Text(cameraRefreshStatus).font(.footnote).foregroundStyle(.secondary)
                    }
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
            let imported = try RouteRepository.importRoute(at: outcome.get())
            selectedRouteIndex = 0
            departure = imported.route.coordinates.first.map {
                RecentDestination(name: imported.route.originName, point: $0)
            }
            isReturnRoute = false
            result = imported
            plannedLiveOrigin = nil
            error = nil
            showingSettings = false
        } catch {
            importError = "无法导入路线。请选择 SmartMap 导出的 GCJ-02 JSON。"
        }
    }

    private func updateBlocking<Content: View>(_ content: Content) -> some View {
        let updatingRoads = updateTask != nil
        let updatingCameras = cameraRefreshTask != nil
        let isUpdating = updatingRoads || updatingCameras
        return content
            .disabled(isUpdating)
            .accessibilityHidden(isUpdating)
            .overlay {
                if isUpdating {
                    ZStack {
                        Color.black.opacity(0.45)
                            .ignoresSafeArea()
                            .accessibilityHidden(true)
                        VStack(spacing: 18) {
                            if updatingRoads {
                                ProgressView("正在下载周边路网…")
                            }
                            if updatingCameras {
                                ProgressView("正在更新避让点位…")
                            }
                            Button("取消更新", role: .cancel) {
                                updateTask?.cancel()
                                cameraRefreshTask?.cancel()
                            }
                            .controlSize(.large)
                            .buttonStyle(.bordered)
                        }
                        .font(.headline)
                        .padding(24)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
                        .padding(20)
                        .accessibilityIdentifier("dataUpdateOverlay")
                    }
                }
            }
            .interactiveDismissDisabled(isUpdating)
    }

    private func refreshCameraData() {
        guard cameraRefreshTask == nil else { return }
        cameraRefreshStatus = nil
        cameraRefreshTask = Task {
            defer { cameraRefreshTask = nil }
            do {
                let count = try await RouteDataUpdates.refreshCameras()
                cameraRefreshStatus = "已更新 \(count) 个违章点位。"
            } catch {
                cameraRefreshStatus = Task.isCancelled ? "已取消点位更新。"
                    : "违章点位更新失败，已保留现有数据。\n\(error.localizedDescription)"
            }
        }
    }

    private func updateRoadData() {
        if usingLiveOrigin, currentOriginFix == nil {
            updateStatus = "请先获取精确定位，再下载当前位置周边的路网。"
            return
        }
        let start = (usingLiveOrigin ? currentOriginFix?.originText : nil)
            ?? originCoordinate?.routeInput ?? origin
        let end = destinationCoordinate?.routeInput ?? destination
        updateStatus = nil
        updateTask = Task {
            defer { updateTask = nil }
            do {
                let (from, to) = try await RouteEngine().resolveEndpoints(origin: start, destination: end,
                                                                          geocoderKey: tencentServiceKey)
                let count = try await RouteDataUpdates.refreshRoads(from: from, to: to)
                RoadFenceStore.shared.load(force: true)
                updateStatus = "已下载周边路网，共 \(count) 条道路。"
            } catch {
                updateStatus = Task.isCancelled ? "已取消更新。" : "路网下载失败，已保留现有数据。\n\(error.localizedDescription)"
            }
        }
    }

    private func plan() {
        interactionStatus = nil
        originFocused = false
        if usingLiveOrigin {
            guard let fix = currentOriginFix else {
                error = nil
                waitingToPlan = true
                location.locate()
                return
            }
            plan(from: fix)
        } else {
            plan(from: nil)
        }
    }

    private func plan(from fix: CurrentLocation.Fix?) {
        let originName = fix != nil ? "当前位置" : (originCoordinate != nil ? origin : nil)
        requestRoute(from: fix?.originText ?? originCoordinate?.routeInput ?? origin,
                     to: destinationCoordinate?.routeInput ?? destination,
                     originMotion: fix?.motion, originName: originName,
                     destinationName: destinationCoordinate != nil ? destination : nil,
                     liveOrigin: fix?.point)
    }

    private func reroute(_ route: RouteResult, from fix: CurrentLocation.Fix) {
        guard let destination = route.destinationCoordinate ?? route.route.coordinates.last else { return }
        let destinationText = String(format: "%.6f, %.6f", locale: Locale(identifier: "en_US_POSIX"),
                                     destination.longitude, destination.latitude)
        requestRoute(from: fix.originText, to: destinationText,
                     originMotion: fix.motion, originName: "当前位置", destinationName: route.route.destinationName,
                     liveOrigin: fix.point)
    }

    private func planReturn(_ route: RouteResult, from fix: CurrentLocation.Fix?, simulated: Bool) {
        guard let departure,
              let start = fix?.point ?? route.destinationCoordinate ?? route.route.coordinates.last else { return }
        requestRoute(from: start.routeInput, to: departure.point.routeInput,
                     originMotion: fix?.motion, originName: fix == nil || simulated ? route.route.destinationName : "当前位置",
                     destinationName: departure.name, liveOrigin: simulated ? nil : fix?.point, returnTrip: true)
    }

    private func requestRoute(from: String, to: String, originMotion: [String: Double]?,
                              originName: String? = nil, destinationName: String? = nil, liveOrigin: CustomRoute.Point? = nil,
                              returnTrip: Bool = false, preferredPath: [CustomRoute.Point]? = nil) {
        guard task == nil else { return }
        error = nil
        returning = returnTrip
        task = Task {
            defer {
                returning = false
                task = nil
            }
            do {
                let response = try await RouteRepository.plan(
                    from: from, to: to, geocoderKey: tencentServiceKey, originMotion: originMotion,
                    originName: originName, destinationName: destinationName
                )
                try Task.checkCancellation()
                selectedRouteIndex = preferredPath.flatMap { path in
                    response.alternatives?.firstIndex { $0.route.coordinates == path }
                } ?? 0
                if result == nil, let point = response.destinationCoordinate {
                    let name = needsAddress(response.route.destinationName) ? point.routeInput : response.route.destinationName
                    rememberDestination(.init(name: name, point: point))
                }
                if result == nil, let point = response.originCoordinate ?? liveOrigin ?? originCoordinate ?? response.route.coordinates.first {
                    departure = .init(name: response.route.originName, point: point)
                }
                if returnTrip, let departure {
                    if let point = liveOrigin ?? response.route.coordinates.first {
                        setEndpoint(.origin, name: response.route.originName, point: point)
                    }
                    setEndpoint(.destination, name: departure.name, point: departure.point)
                    isReturnRoute = true
                }
                plannedLiveOrigin = liveOrigin
                planRevision += 1
                result = response

            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
        }
    }

}


private struct DestinationSearchInput: UIViewRepresentable {
    @Binding var text: String
    let requestsFocus: Bool
    let onSubmit: () -> Void

    final class Field: UITextField {
        var requestsFocus = false
        private var didAutofocus = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            focusOnPresentation()
        }

        func focusOnPresentation() {
            guard window != nil, requestsFocus, !didAutofocus else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window != nil, self.requestsFocus, !self.didAutofocus else { return }
                self.didAutofocus = self.isFirstResponder || self.becomeFirstResponder()
            }
        }
    }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var input: DestinationSearchInput

        init(_ input: DestinationSearchInput) {
            self.input = input
        }

        @objc func textChanged(_ field: UITextField) {
            guard field.markedTextRange == nil else { return }
            input.text = field.text ?? ""
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            input.onSubmit()
            return false
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> Field {
        let field = Field()
        field.placeholder = "搜索目的地"
        field.accessibilityIdentifier = "destinationSearchInput"
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.returnKeyType = .search
        field.clearButtonMode = .whileEditing
        field.delegate = context.coordinator
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.addTarget(context.coordinator, action: #selector(Coordinator.textChanged(_:)), for: .editingChanged)
        return field
    }

    func updateUIView(_ field: Field, context: Context) {
        context.coordinator.input = self
        if field.markedTextRange == nil, field.text != text { field.text = text }
        if field.requestsFocus != requestsFocus {
            field.requestsFocus = requestsFocus
            if !requestsFocus { field.resignFirstResponder() }
        }
        field.focusOnPresentation()
    }
}
