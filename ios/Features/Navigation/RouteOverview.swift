import SwiftUI
import AVFoundation
import CoreLocation

// The map fills the window. Only its camera needs the space between the floating controls.
private struct RouteCameraBounds: PreferenceKey {
    static var defaultValue: Anchor<CGRect>? { nil }
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
        value = nextValue() ?? value
    }
}

struct RouteOverview: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let result: RouteResult
    let revision: Int
    let alternatives: [RouteResult]
    let selectedIndex: Int
    let onSelect: (Int) -> Void
    let mapKey: String
    let nativeKey: String
    let mapSession: TencentMapSession
    let backgroundNavigation: Bool
    let plannedLiveOrigin: CustomRoute.Point?
    @ObservedObject var location: CurrentLocation
    let cameraMarkers: [NavigationMapMarker]
    @State private var live = false
    @State private var simulatedMS = 0.0
    @State private var navigation = LiveRouteNavigation()
    let rerouting: Bool
    let rerouteError: String?
    let returning: Bool
    let onSaveFavorite: () -> Void
    let onReturn: ((CurrentLocation.Fix?, Bool) -> Void)?
    @State private var returnRequested = false
    @State private var returnNeedsLocation = false
    let onReroute: (CurrentLocation.Fix) -> Void
    let onBack: () -> Void
    let track: RouteTrack
    @State private var distance = 0.0
    @State private var speed = 1.0
    @State private var running = false
    @State private var simulating = false
    @State private var showsOverview = false
    @State private var browsingMap = false
    @State private var controlsShownAt: ContinuousClock.Instant?
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @State private var recenterCamera = 0
    @State private var markerHeading: DirectionReading?
    @AppStorage(NavigationVoice.modeKey) private var soundMode = NavigationVoice.defaultMode
    @AppStorage(NavigationVoice.backgroundKey) private var backgroundVoice = false
    @AppStorage(NavigationVoice.remindersKey) private var roadReminders = true
    let onChooseExit: () -> Void
    @AppStorage(NavigationVoice.rateKey) private var voiceRate = NavigationVoice.normalRate
    @State private var showingVoiceSettings = false
    @State private var showingDirection = false
    @State private var speech = NavigationVoice.makeSynthesizer(tracePlayback: true)
    @State private var showingPoints = false
    @State private var selectedPoint: RouteResult.ReviewPoint?
    @State private var showingRouteDetails = false
    @State private var roadLabels: [CustomRoute.Point: TencentRoadLabels] = [:]
    @AppStorage("smartmap.showTraffic") private var showTraffic = true
    @State private var routeTraffic: RouteTraffic?
    @State private var trafficChecked = false
    @State private var trafficAlerts = RouteTraffic.Alerts()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    private let simulationSpeedKPH = 50.0

    init(result: RouteResult, revision: Int, alternatives: [RouteResult], selectedIndex: Int, onSelect: @escaping (Int) -> Void, mapKey: String, nativeKey: String, mapSession: TencentMapSession, location: CurrentLocation,
         cameraMarkers: [NavigationMapMarker],
         backgroundNavigation: Bool, plannedLiveOrigin: CustomRoute.Point?, rerouting: Bool, rerouteError: String?,
         returning: Bool, onSaveFavorite: @escaping () -> Void, onChooseExit: @escaping () -> Void, onReturn: ((CurrentLocation.Fix?, Bool) -> Void)?, onReroute: @escaping (CurrentLocation.Fix) -> Void,
         onBack: @escaping () -> Void) {
        self.result = result
        self.revision = revision
        self.alternatives = alternatives
        self.selectedIndex = selectedIndex
        self.onSelect = onSelect
        self.mapKey = mapKey
        self.nativeKey = nativeKey
        self.mapSession = mapSession
        self.location = location
        self.cameraMarkers = cameraMarkers
        self.backgroundNavigation = backgroundNavigation
        self.plannedLiveOrigin = plannedLiveOrigin
        self.onBack = onBack
        self.rerouting = rerouting
        self.rerouteError = rerouteError
        self.onReroute = onReroute
        self.returning = returning
        self.onSaveFavorite = onSaveFavorite
        self.onChooseExit = onChooseExit
        self.onReturn = onReturn
        track = RouteTrack(result.route, segmentSeconds: result.segmentSeconds)
    }

    private var liveFix: CurrentLocation.Fix? {
        guard location.hasPreciseLocation, let fix = location.latest, fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge) else { return nil }
        return fix
    }

    private var progress: Double? {
        live ? navigation.activeDistance : distance
    }

    private var driving: Bool { live || simulating }
    private var showingArrival: Bool { driving && !rerouting && navigation.state == .arrived }

    private var prefersSymbols: Bool {
        driving && !voiceOverEnabled && navigation.prefersSymbols(in: soundMode)
    }

    private var mapWarning: LiveRouteNavigation.MapWarning? {
        guard driving else { return nil }
        if rerouteError != nil || navigation.state == .offRoute { return .urgent }
        return rerouting ? nil : navigation.mapWarning
    }
    private var navigationActive: Bool {
        scenePhase == .active || (live && backgroundNavigation && backgroundVoice)
    }

    private var mapPose: RoutePose? {
        if driving, let pose = navigation.cue?.pose { return pose }
        if !live { return simulating ? track.drivingPose(at: distance) : track.pose(at: distance) }
        if let progress { return track.drivingPose(at: progress) }
        return liveFix.map { fix in
            let direction = DirectionReading.forMarker(fix, phone: markerHeading)
            return RoutePose.marker(at: fix.point, heading: direction?.degrees)
        }
    }

    private var nextManeuver: RouteResult.Turn? {
        guard let progress, progress < track.length else { return nil }
        return driving ? navigation.cue?.turn : result.nextManeuver(after: progress)
    }

    private var roadLabelLocation: CustomRoute.Point? {
        guard !rerouting, let progress, let maneuver = nextManeuver,
              !driving || maneuver.distance - progress <= 600 else { return nil }
        return track.pose(at: maneuver.distance).point
    }

    private var currentRoadLocation: CustomRoute.Point? {
        guard driving, !rerouting, let progress, progress < track.length else { return nil }
        return currentRoadLocation(at: progress)
    }

    private func currentRoadLocation(at progress: Double) -> CustomRoute.Point {
        if let section = result.roadSection(at: progress, distances: track.distances) {
            let start = track.distances[section.startIndex]
            let end = track.distances[section.endIndex]
            return track.pose(at: start + min(30, (end - start) / 2)).point
        }
        let sample = (progress / 80).rounded(.down) * 80
        return track.pose(at: sample).point
    }

    private func currentRoadName(at progress: Double) -> String? {
        result.roadSection(at: progress, distances: track.distances)?.name
            ?? roadLabels[currentRoadLocation(at: progress)]?.street
    }

    private var guidanceMarkers: [NavigationMapMarker] {
        var reviewMarkers: [NavigationMapMarker] = result.points.map { point in
            let label = point.matched ? "待避让" : "供复核"
            return .init(point: .init(latitude: point.latitude, longitude: point.longitude),
                         title: "\(label) · \(point.name ?? "点位")",
                         symbol: point.matched ? "exclamationmark.triangle.fill" : "camera.fill", pointID: point.id)
        }
        if !driving, let point = plannedLiveOrigin, (result.originGapMeters ?? 0) >= 12 {
            reviewMarkers.append(.init(point: point, title: "定位点", symbol: "location.fill"))
        }
        if let point = result.destinationCoordinate, result.destinationGapNotice != nil,
           !driving || showsOverview || (progress.map { track.length - $0 <= 650 } ?? false) {
            reviewMarkers.append(.init(point: point, title: "目的地 · " + result.route.destinationName,
                                       symbol: "mappin.circle.fill"))
        }
        guard !rerouting, let progress else { return reviewMarkers }
        let followsRoute = driving && !showsOverview
        let start = followsRoute ? (progress / 40).rounded(.down) * 40 : 0
        let limit = followsRoute ? min(track.length, start + 650) : track.length
        guard limit >= start else { return reviewMarkers }
        let window = start...limit

        struct Landmark {
            let distance: Double
            var title: String
            let symbol: String?
            let priority: Int
        }

        var landmarks: [Landmark] = []
        for step in result.guidanceSteps ?? [] where window.contains(step.distance) {
            landmarks.append(.init(distance: step.distance, title: step.instruction,
                                   symbol: guidanceSymbol(step), priority: 6))
        }
        for signal in result.trafficSignals ?? [] where window.contains(signal) {
            landmarks.append(.init(distance: signal, title: "信号灯", symbol: nil, priority: 2))
        }
        for junction in result.junctions ?? [] where junction.isRelevant && window.contains(junction.distance) {
            if result.insideRoundabout(junction.distance) { continue }
            let direction = junction.guidanceDirection ?? junction.selectedDirection ?? "路口"
            let road = junction.name ?? junction.connection.flatMap { $0.roadName.isEmpty ? nil : $0.roadName }
            let title = road.map { "\($0) · \(direction)" }
                ?? (junction.guidanceDirection != nil ? direction : "路口 · \(direction)")
            let symbol = direction == "直行" ? "signpost.right.fill" : turnSymbol(direction)
            landmarks.append(.init(distance: junction.distance, title: title, symbol: symbol,
                                   priority: junction.guidanceDirection != nil ? 4 : 1))
        }
        for turn in result.turns where window.contains(turn.distance) && turn.direction != "直行" {
            if result.insideRoundabout(turn.distance) { continue }
            let title = turn.roadTransition.map { turn.direction == "驶入\($0)" ? turn.direction : "\(turn.direction) · 驶入\($0)" }
                ?? turn.direction
            landmarks.append(.init(distance: turn.distance, title: title, symbol: turnSymbol(turn.direction),
                                   priority: turn.roadTransition != nil ? 5 : 3))
        }

        var grouped: [Landmark] = []
        for landmark in landmarks.sorted(by: { $0.distance < $1.distance }) {
            guard let nearby = grouped.last, landmark.distance - nearby.distance <= 20 else {
                grouped.append(landmark)
                continue
            }
            var preferred = landmark.priority > nearby.priority ? landmark : nearby
            let other = landmark.priority > nearby.priority ? nearby : landmark
            if other.title.contains("信号灯"), !preferred.title.contains("信号灯") {
                preferred.title += " · 信号灯"
            }
            if other.title.contains("交叉口"), !preferred.title.contains("交叉口"),
               let name = other.title.components(separatedBy: " · ").first {
                preferred.title = name + " · " + preferred.title
            }
            grouped[grouped.count - 1] = preferred
        }
        return grouped.map {
            .init(point: track.pose(at: $0.distance).point, title: $0.title, symbol: $0.symbol)
        } + reviewMarkers
    }

    private var visibleTraffic: RouteTraffic? {
        guard showTraffic, routeTraffic?.source == track.points else { return nil }
        return routeTraffic
    }

    private func refreshRouteTraffic() async {
        guard result.isVerifiedLocalRoute, showTraffic, scenePhase == .active, !mapKey.isEmpty else { return }
        if routeTraffic?.source != track.points {
            routeTraffic = nil
            trafficChecked = false
        }
        while !Task.isCancelled {
            let traffic = try? await RouteTraffic.load(track: track, key: mapKey)
            guard !Task.isCancelled else { return }
            if let traffic { routeTraffic = traffic }
            trafficChecked = true
            do { try await Task.sleep(for: .seconds(120)) } catch { return }
        }
    }

    @ViewBuilder
    private var trafficLegend: some View {
        if showTraffic, trafficChecked {
            Group {
                if visibleTraffic != nil {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) {
                            ForEach(RouteTraffic.Level.allCases, id: \.rawValue) { level in
                                Label(level.title, systemImage: "circle.fill")
                                    .labelStyle(TrafficLegendLabel(color: Color(uiColor: level.color)))
                            }
                            Label("暂无数据", systemImage: "circle.fill")
                                .labelStyle(TrafficLegendLabel(color: NavigationPalette.accent))
                        }
                        Text("沿途路况")
                    }
                } else {
                    Text("沿线暂无可用路况")
                }
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color(uiColor: .secondarySystemBackground), in: Capsule())
        }
    }

    private func routeMap(insets: UIEdgeInsets) -> some View {
        TencentRoutePreview(route: result.route, pose: mapPose,
                            key: mapKey, nativeKey: nativeKey, session: mapSession,
                            followsLocation: driving && !showsOverview && !browsingMap,
                            headingUp: driving && !showsOverview, showsTraffic: showTraffic,
                            recenterToken: recenterCamera, cameraInsets: insets,
                            guidanceMarkers: guidanceMarkers, cameraMarkers: cameraMarkers, traffic: visibleTraffic,
                            showsFenceWarning: !driving,
                            onReviewPoint: { id in
                                selectedPoint = result.points.first { $0.id == id }
                            }, onCameraGesture: {
                                guard driving, !showsOverview else { return }
                                browsingMap = true
                            }, onMapTap: driving ? toggleControls : nil)
            .overlay {
                if let mapWarning { NavigationMapWarning(level: mapWarning) }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("routeMapSurface")
    }

    private var cameraArea: some View {
        Color.clear
            .anchorPreference(key: RouteCameraBounds.self, value: .bounds) { $0 }
            .overlay(alignment: .trailing) {
                if driving, !rerouting, let progress {
                    let fraction = min(1, max(0, progress / max(1, track.length)))
                    GeometryReader { proxy in
                        ZStack(alignment: .bottom) {
                            Capsule().fill(.regularMaterial)
                            Capsule().fill(NavigationPalette.accent).frame(height: proxy.size.height * fraction)
                            Circle().fill(.white).stroke(NavigationPalette.accent, lineWidth: 3)
                                .offset(y: -max(0, proxy.size.height - proxy.size.width) * fraction)
                        }
                    }
                    .frame(width: 11).frame(maxHeight: 132)
                    .padding(.vertical, 8).padding(.trailing, 13)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("路线进度").accessibilityValue(fraction.formatted(.percent))
                    .accessibilityIdentifier("navigationProgress").allowsHitTesting(false)
                }
            }
    }

    private static func panelWidth(in size: CGSize) -> CGFloat {
        guard size.width >= 560, size.width > size.height else { return 0 }
        // Leave room for five 46 pt controls, their gaps and the panel margins.
        return min(340, max(276, (size.width * 0.38).rounded()))
    }

    var body: some View {
        GeometryReader { geometry in
            let width = Self.panelWidth(in: geometry.size)
            HStack(spacing: 0) {
                if width > 0, !showingArrival {
                    sidePanel
                        .frame(width: width)
                        .frame(maxHeight: .infinity)
                        .tint(NavigationPalette.accent)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("routeSidePanel")
                }
                VStack(spacing: 0) {
                    if driving {
                        VStack(spacing: 6) {
                            if width == 0, !showingArrival { navigationInstructions }
                            tripPanel(landscape: width > 0)
                        }
                        .padding(.horizontal, width > 0 ? 8 : 12)
                        .padding(.vertical, width > 0 ? 8 : 6)
                        .frame(width: width > 0 ? width : nil)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    cameraArea
                        .allowsHitTesting(false)
                        .frame(minHeight: min(160, geometry.size.height * 0.3))
                    if driving, showsOverview || browsingMap {
                        resumeNavigation(compact: width > 0)
                            .padding(.horizontal, 12)
                            .padding(.bottom, 8)
                    } else if !driving, width == 0 {
                        ViewThatFits(in: .vertical) {
                            routeCard.fixedSize(horizontal: false, vertical: true)
                            ScrollView { routeCard }.frame(maxHeight: 320)
                        }
                        .layoutPriority(1)
                    }
                }
            }
        }
        .backgroundPreferenceValue(RouteCameraBounds.self) { anchor in
            GeometryReader { screen in
                let bounds = anchor.map { screen[$0] } ?? CGRect(origin: .zero, size: screen.size)
                routeMap(insets: UIEdgeInsets(top: max(0, bounds.minY), left: max(0, bounds.minX),
                                              bottom: max(0, screen.size.height - bounds.maxY),
                                              right: max(0, screen.size.width - bounds.maxX)))
            }
            .ignoresSafeArea(.container)
        }
        .navigationTitle(live ? "驾车导航" : simulating ? "模拟导航" : "路线预览")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.hidden, for: .navigationBar)
        .toolbar(driving ? .hidden : .visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button("返回", action: onBack) }
            ToolbarItem(placement: .topBarTrailing) { options(titled: false) }
        }
        .task(id: controlsTimeout) {
            guard let shownAt = controlsTimeout else { return }
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            guard controlsTimeout == shownAt else { return }
            controlsShownAt = nil
        }
        .onChange(of: driving) { _, _ in controlsShownAt = nil }
        .task(id: showTraffic && scenePhase == .active ? track.points : []) { await refreshRouteTraffic() }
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
                simulatedMS += min(seconds, 0.25) * speed * 1000
                guard let frame = navigation.simulate(result, elapsedMS: simulatedMS, rate: speed, voiceRate: voiceRate) else {
                    running = false
                    return
                }
                distance = frame.arrived == true ? track.length : (frame.progress ?? distance)
                let text = frame.automaticSpeech(includeReminders: roadReminders && !showingVoiceSettings)
                announce(frame, text: text)
                if frame.arrived == true {
                    running = false
                    return
                }
            }
        }
        .task(id: live) {
            guard live else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                if liveFix == nil && !rerouting { waitForNavigationFix() }
            }
        }
        .onReceive(location.sensors.$phone) { heading in
            if live && navigation.cue?.position == nil && liveFix?.motion == nil { markerHeading = heading }
        }
        .onReceive(location.$latest) { fix in
            guard live else { return }
            if returnNeedsLocation, !rerouting, let onReturn, location.hasPreciseLocation,
               let fix, fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge) {
                returnNeedsLocation = false
                NavigationVoice.stop(speech)
                returnRequested = true
                onReturn(fix, false)
            } else if let fix {
                receiveNavigationFix(fix)
            } else {
                waitForNavigationFix()
            }
        }
        .onChange(of: selectedIndex) { _, _ in
            if !driving { selectedPoint = nil }
        }
        .onChange(of: revision) { _, _ in
            let needsDeparture = navigation.state == .waiting || returnRequested
            let returningToStart = returnRequested
            trafficAlerts = .init()
            returnRequested = false
            navigation = LiveRouteNavigation(confirmDeparture: needsDeparture)
            simulatedMS = 0
            if simulating {
                pause()
                _ = navigation.simulate(result, elapsedMS: 0, rate: speed, voiceRate: voiceRate)
            }
            if driving {
                speak(returningToStart ? "返航路线已规划。" : "路线已更新。", alert: true)
            }
            if live { location.locate(forNavigation: true, continueInBackground: backgroundNavigation) }
            distance = 0
            if live, let fix = liveFix { receiveNavigationFix(fix) }
        }
        .onChange(of: rerouteError) { _, error in
            if error != nil {
                if driving {
                    speak(returnRequested ? "返航路线规划失败。" : "重新规划失败，请确认路线。", interrupt: true, alert: true)
                }
                returnRequested = false
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active && !navigationActive {
                pause()
                if live, !backgroundNavigation { waitForNavigationFix() }
            } else if phase == .active, live, backgroundNavigation, !backgroundVoice, !rerouting {
                navigation.requestFreshGuidance()
            }
        }
        .onReceive(RoadFenceStore.shared.$exitEvent.dropFirst()) { _ in
            guard live else { return }
            speak("已驶出本地路网覆盖范围，无法继续本地避让规划。", alert: true)
        }
        .sheet(isPresented: Binding(get: { selectedPoint != nil }, set: { if !$0 { selectedPoint = nil } })) {
            if let point = selectedPoint, let id = point.id {
                AppSheet(title: point.name ?? "车友评论", closeTitle: "完成", onClose: { selectedPoint = nil }) {
                    PointComments(id: id)
                }
            }
        }
        .onChange(of: simulating) { _, enabled in location.setSimulating(enabled) }
        .sheet(isPresented: $showingDirection) { DirectionPanel(location: location) }
        .sheet(isPresented: $showingRouteDetails) { routeDetailsSheet }
        .sheet(isPresented: $showingVoiceSettings) {
            AppSheet(title: "导航语音", closeTitle: "完成", onClose: { showingVoiceSettings = false }) {
                Form { NavigationVoiceSettings() }
            }
        }
        .onChange(of: soundMode) { _, mode in
            if speech.isSpeaking { navigation.interrupted() }
            NavigationVoice.stop(speech)
            if mode == .guidance, driving, !rerouting, !showingVoiceSettings,
               let replay = navigation.matchedReplay {
                speak(replay, interrupt: true)
            }
        }
        .onDisappear {
            if simulating { location.setSimulating(false) }
            pause()
            if live { location.stop() }
        }
    }

    private func receiveNavigationFix(_ fix: CurrentLocation.Fix) {
        guard result.isVerifiedLocalRoute, !rerouting else { return }
        guard location.hasPreciseLocation, fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge)
        else { waitForNavigationFix(); return }
        let previous = navigation.state
        #if DEBUG
        let receivedAt = Date()
        #endif
        let text = navigation.update(fix, route: result, voiceRate: voiceRate,
                                     includeReminders: roadReminders && !showingVoiceSettings,
                                     speechBusy: speech.isSpeaking)
        if navigationActive, !RoadFenceStore.shared.outside, let matchedFix = navigation.automaticReroute(fix) {
            NavigationVoice.stop(speech)
            speak(navigation.state == .waiting ? "正在根据出发方向重新规划。" : "已偏航，正在重新规划。", interrupt: true, alert: true)
            onReroute(matchedFix)
            return
        }
        if let frame = navigation.cue, !(navigation.state == .offRoute && RoadFenceStore.shared.outside) {
            #if DEBUG
            if text != nil {
                NavigationVoice.trace.debug("Guidance fix=\(fix.timestamp.timeIntervalSince1970) received=\(receivedAt.timeIntervalSince1970) ready=\(Date().timeIntervalSince1970) routeMeters=\(navigation.activeDistance ?? -1) accuracy=\(fix.accuracy)")
            }
            #endif
            announce(frame, text: text)
        }
        if text == nil && previous == .onRoute && navigation.state != .onRoute {
            NavigationVoice.stop(speech)
        }
        if navigation.state == .arrived { location.stop() }
    }

    private func waitForNavigationFix() {
        guard !rerouting, navigation.waitForFix() else { return }
        speak("定位信号弱，正在重新定位。", interrupt: true, alert: true)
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
        case .waiting: return navigation.cue?.text ?? "等待定位…"
        case .offRoute: return "已偏航"
        case .arrived: return "已到达"
        case .onRoute: return "沿路线行驶"
        }
    }

    private func guidanceSymbol(_ step: RouteResult.GuidanceStep) -> String {
        if step.kind == "circleEnter" { return "arrow.counterclockwise" }
        if step.kind == "circleExit" { return "arrow.up.right" }
        if step.instruction.hasPrefix("左转") { return turnSymbol("左转") }
        if step.instruction.hasPrefix("右转") { return turnSymbol("右转") }
        if step.side == "left" { return "arrow.up.left" }
        if step.side == "right" { return "arrow.up.right" }
        if step.side == "middle" { return "arrow.up" }
        return "road.lanes"
    }

    private func turnSymbol(_ direction: String) -> String {
        switch direction {
        case "掉头": return "arrow.uturn.backward"
        case "进入环岛": return "arrow.clockwise"
        case "直行", "分岔直行", "驶入主路", "驶入辅路", "保持在辅路": return "arrow.up"
        case "驶入匝道", "匝道", "汇入主路", "汇入辅路": return "signpost.right.fill"
        case "走左侧分岔", "偏左转", "靠左": return "arrow.up.left"
        case "走右侧分岔", "偏右转", "靠右": return "arrow.up.right"
        case "左后转": return "arrow.down.left"
        case "右后转": return "arrow.down.right"
        case "左转": return "arrow.turn.up.left"
        case "右转", "走右转专用道": return "arrow.turn.up.right"
        default: return "signpost.right.fill"
        }
    }

    @ViewBuilder
    private var drivingGuidance: some View {
        if rerouting {
            ProgressView(returning ? "正在规划返航路线…" : "正在从当前位置重新规划…")
        } else if driving, navigation.state == .onRoute, let progress, track.length - progress <= 220 {
            let meters = Int(ceil(max(0, track.length - progress)))
            if prefersSymbols {
                Label("\(meters) 米", systemImage: "flag.checkered").font(.title2.bold())
            } else {
                Text("距驾车终点 \(meters) 米").font(.title2.bold())
            }
            if let notice = result.destinationGapNotice { Text(notice).font(.footnote) }
        } else if prefersSymbols {
            Image(systemName: "arrow.up").font(.title.bold())
                .foregroundStyle(NavigationPalette.guidanceAccent)
                .accessibilityLabel("沿路线行驶")
        } else if live {
            Text(liveStatus).font(.title2.bold())
            if location.hasLocationAccess, !location.hasPreciseLocation {
                Button("本次使用精确位置") { location.requestPreciseLocation() }.font(.footnote)
            }
            if location.canOpenSettings {
                Button("打开定位设置") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }.font(.footnote)
            }
        } else if simulating {
            Text("沿路线行驶").font(.title2.bold())
        } else {
            Text("沿规划路线行驶").font(.headline)
        }
    }

    @ViewBuilder
    private var sidePanel: some View {
        if driving {
            VStack(spacing: 6) {
                // A full-height scroll view would swallow map gestures in the empty gap.
                ViewThatFits(in: .vertical) {
                    navigationInstructions.fixedSize(horizontal: false, vertical: true)
                    ScrollView { navigationInstructions }
                }
                .id(nextManeuver?.distance)
                Spacer(minLength: 0)
            }
            .padding(8)
        } else {
            VStack(spacing: 8) {
                ScrollView {
                    routeSummary.padding(.horizontal, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                Divider()
                routeActions.labelStyle(.titleOnly)
            }
            .padding(10)
            .modifier(FloatingRoutePanel())
            .padding(8)
        }
    }

    private var navigationInstructions: some View {
        VStack(spacing: 6) {
            replayableManeuver
            navigationLanes
        }
    }

    private var replayableManeuver: some View {
        maneuverCard
            .contentShape(Rectangle())
            .onTapGesture {
                guard !rerouting else { return }
                let replay = navigation.state == .onRoute ? navigation.matchedReplay : navigation.cue?.replay
                if let replay { speak(replay, interrupt: true) }
            }
            .accessibilityHint("点按重播当前提示")
    }

    @ViewBuilder
    private var navigationLanes: some View {
        if !rerouting, let guide = navigation.displayedLanes(on: result, track: track) {
            let turnMeters = nextManeuver.flatMap { turn in
                progress.map { (turn.distance - $0).rounded(.up) }
            }
            NavigationLaneCard(guide: guide, showsDistance: turnMeters != guide.meters.map(Double.init),
                               prefersSymbols: prefersSymbols)
        }
    }

    private var maneuverCard: some View {
        let step = nextManeuver.flatMap { turn in
            result.guidanceSteps?.first { abs($0.distance - turn.distance) < 0.01 && $0.command == turn.direction }
        }
        let labels = roadLabelLocation.flatMap { roadLabels[$0] }
        let tencentTitle = step == nil ? labels?.intersection ?? labels?.street : nil
        let localTitle = nextManeuver?.roadName
        let roadTitle = tencentTitle ?? localTitle.flatMap { $0.isEmpty ? nil : $0 }
        let roadBelowDistance = prefersSymbols && nextManeuver != nil ? navigation.cue?.ahead.map {
            $0.road.isEmpty ? $0.current : $0.road
        } : nil
        return NavigationManeuverCard(roadTitle: driving ? nil : roadTitle,
                                      showsTencentAttribution: tencentTitle != nil,
                                      driving: driving) {
            if let failure = navigation.failure {
                Text(failure)
            } else if !rerouting, let maneuver = nextManeuver, let progress {
                let direction = step?.instruction ?? navigation.cue?.maneuver?.instruction ?? maneuver.roadTransition.flatMap { transition in
                    maneuver.direction == "驶入\(transition)" ? nil : "\(maneuver.direction)，驶入\(transition)"
                } ?? maneuver.direction
                ManeuverInstruction(meters: maneuver.distance - progress, direction: direction,
                                    symbol: step.map(guidanceSymbol) ?? turnSymbol(maneuver.direction),
                                    onDarkPanel: driving, prefersSymbols: prefersSymbols, road: roadBelowDistance)
            } else {
                drivingGuidance
            }
        } guidance: {
            if driving, let rerouteError {
                Text(rerouteError).font(.footnote).lineLimit(2)
            }
            if !rerouting, let progress, progress < track.length {
                if driving {
                    if let cue = navigation.cue {
                        if !prefersSymbols, let warning = navigation.laneAlert {
                            Text(warning)
                                .font(.subheadline.bold())
                                .foregroundStyle(.yellow)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("laneAlert")
                        }
                        let roads = cue.ahead.map {
                            NavigationRoadText.line(current: $0.current, road: $0.road)
                        } ?? ""
                        let signal = prefersSymbols ? nil : cue.signalMeters.flatMap { $0 > 0 ? Int(exactly: $0.rounded(.up)) : nil }
                        if roadBelowDistance == nil && (!roads.isEmpty || signal != nil) {
                            NavigationRoadLine(roads: roads, signalMeters: signal)
                        }
                        if (!prefersSymbols || !roadReminders), let cross = cue.ahead?.crossing {
                            Text("\(cross.meters) 米后直行通过 \(cross.name)")
                                .font(.subheadline)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !prefersSymbols, let after = cue.ahead?.after, !after.isEmpty {
                            Text(after)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(NavigationPalette.guidanceAccent)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let branches = cue.branches, !branches.isEmpty {
                            HStack(spacing: 6) {
                                ForEach(Array(branches.enumerated()), id: \.offset) { _, branch in
                                    let primary = branch.selected && branch.direction == step?.command
                                    Image(systemName: primary ? step.map(guidanceSymbol) ?? turnSymbol(branch.direction)
                                          : turnSymbol(branch.direction))
                                        .opacity(branch.selected ? 1 : 0.45)
                                }
                            }
                        }
                    }
                } else {
                    junctionGuidance(at: progress)
                }
            }
        }
    }

    private var speedKPH: Int? {
        if simulating { return running ? Int(simulationSpeedKPH.rounded()) : 0 }
        guard let speed = liveFix?.speedMetersPerSecond, speed.isFinite, speed >= 0 else { return nil }
        return Int((speed * 3.6).rounded())
    }

    // The timeout belongs to the user's interaction, independent of GPS and simulation updates.
    private var controlsTimeout: ContinuousClock.Instant? {
        guard driving, live || running, !voiceOverEnabled, !returnNeedsLocation,
              !showingVoiceSettings, !showingDirection, !showingPoints, selectedPoint == nil
        else { return nil }
        return controlsShownAt
    }

    private func toggleControls() {
        guard driving else { return }
        controlsShownAt = controlsShownAt == nil ? .now : nil
    }

    private func resumeNavigation(compact: Bool) -> some View {
        Button {
            showsOverview = false
            browsingMap = false
            recenterCamera += 1
            controlsShownAt = nil
        } label: {
            Label("继续导航", systemImage: "location.fill")
                .font(compact ? .headline : .title2.bold())
                .frame(maxWidth: compact ? nil : .infinity, minHeight: 44)
        }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("resumeNavigation")
    }

    private func tripPanel(landscape: Bool) -> some View {
        VStack(spacing: 0) {
            Group {
                if showingArrival {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 8) {
                            Label("已到达", systemImage: "flag.checkered")
                                .font(.headline).foregroundStyle(.mint).fixedSize()
                            Text(result.route.destinationName)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(landscape ? 2 : 1)
                                .minimumScaleFactor(0.8)
                        }
                        if let notice = result.destinationGapNotice { Text(notice).font(.footnote) }
                    }
                    .padding(.vertical, 6)
                    .accessibilityIdentifier("navigationArrival")
                } else if rerouting {
                    Text(returning ? "规划返航中" : "重新规划中").font(.subheadline)
                } else {
                    NavigationTripReadout(
                        landscape: landscape, simulated: simulating, speedKPH: speedKPH,
                        remainingMeters: progress.map { max(0, track.length - $0) },
                        remainingSeconds: navigation.cue?.remainingSeconds ?? progress.flatMap(track.timeRemaining(at:))
                    )
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, landscape ? 16 : 12)
            .frame(maxWidth: .infinity, minHeight: landscape ? 60 : 44)
            .contentShape(Rectangle())
            .onTapGesture(perform: toggleControls)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("navigationTripStatus")
            .accessibilityHint("轻点显示或收起导航操作")

            drivingControls
                .padding(.horizontal, 6)
                .padding(.bottom, 6)
        }
        .tint(NavigationPalette.accent)
        .background(Color(red: 0.055, green: 0.13, blue: 0.18).opacity(0.91),
                    in: RoundedRectangle(cornerRadius: landscape ? 16 : 13, style: .continuous))
        .shadow(color: .black.opacity(0.16), radius: 5, y: 2)
    }

    @ViewBuilder
    private var drivingControls: some View {
        if controlsShownAt != nil || voiceOverEnabled {
            HStack(spacing: 0) {
                Button(action: exitNavigation) {
                    Image(systemName: "xmark").modifier(MapControlLayout())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("退出导航")
                Spacer(minLength: 4)
                if simulating {
                    simulationControl
                    Spacer(minLength: 4)
                }
                Menu {
                    NavigationSoundPicker(mode: $soundMode).pickerStyle(.inline)
                } label: {
                    Image(systemName: soundMode.symbol).modifier(MapControlLayout())
                }
                .accessibilityLabel("语音播报")
                .accessibilityValue(soundMode.rawValue)
                .accessibilityIdentifier("navigationSound")
                if onReturn != nil {
                    Spacer(minLength: 4)
                    returnControl
                }
                Spacer(minLength: 4)
                options(titled: true)
            }
            .simultaneousGesture(TapGesture().onEnded { controlsShownAt = .now })
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("navigationControls")
        }
    }

    @ViewBuilder
    private var returnControl: some View {
        if let onReturn {
            Button {
                if returnNeedsLocation {
                    returnNeedsLocation = false
                    return
                }
                if live && liveFix == nil {
                    returnNeedsLocation = true
                    waitForNavigationFix()
                    location.locate(forNavigation: true, continueInBackground: backgroundNavigation)
                    return
                }
                returnNeedsLocation = false
                if simulating { pause() }
                NavigationVoice.stop(speech)
                returnRequested = true
                if simulating, distance >= track.length, let end = track.points.last {
                    let motion = navigation.cue?.bearing.map { ["heading": ($0 + 360).truncatingRemainder(dividingBy: 360),
                                                               "speed": simulationSpeedKPH / 3.6, "accuracy": 1.0] }
                    onReturn(.init(point: end, accuracy: 1, motion: motion, timestamp: .now), true)
                } else { onReturn(live ? liveFix : nil, false) }
            } label: {
                Image(systemName: returnNeedsLocation ? "xmark" : "arrow.uturn.backward")
                    .modifier(MapControlLayout())
            }
            .buttonStyle(.plain)
            .disabled(rerouting)
            .accessibilityLabel(returnNeedsLocation ? "取消等待定位返航" : "一键返航")
            .accessibilityIdentifier("returnToOrigin")
        }
    }

    private func exitNavigation() {
        returnNeedsLocation = false
        returnRequested = false
        pause()
        if live { location.stop() }
        live = false
        simulatedMS = 0
        simulating = false
        showsOverview = false
        browsingMap = false
        distance = 0
        navigation = LiveRouteNavigation()
        if rerouting { onBack() }
    }

    @ViewBuilder
    private var simulationControl: some View {
        let title = running ? "暂停模拟" : distance >= track.length ? "再开一遍"
            : distance > 0 ? "继续模拟" : "模拟开车"
        let symbol = running ? "pause.fill" : "play.fill"
        if simulating {
            Button(action: toggleSimulation) {
                Image(systemName: symbol)
                    .font(.title3.bold())
                    .frame(width: 46, height: 46)
                    .foregroundStyle(NavigationPalette.onAccent)
                    .background(NavigationPalette.accent, in: RoundedRectangle(cornerRadius: 12))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .disabled(rerouting || !result.isVerifiedLocalRoute)
        } else {
            Button(title, systemImage: symbol, action: toggleSimulation)
                .buttonStyle(.borderless)
                .controlSize(.large)
                .disabled(rerouting || !result.isVerifiedLocalRoute)
        }
    }

    private func toggleSimulation() {
        guard result.isVerifiedLocalRoute else { return }
        if running {
            pause()
        } else {
            let starting = !simulating || distance >= track.length
            if starting {
                distance = 0
                simulatedMS = 0
                navigation = LiveRouteNavigation()
                trafficAlerts = .init()
            }
            if !simulating {
                showsOverview = false
                browsingMap = false
            }
            simulating = true
            if starting {
                guard let frame = navigation.simulate(result, elapsedMS: 0, rate: speed, voiceRate: voiceRate) else { return }
                if let prompt = frame.prompt ?? ((frame.turnAt ?? track.length) < 450 ? frame.replay : nil) {
                    speak("开始模拟导航。" + prompt, interrupt: true)
                } else {
                    speak(LiveRouteNavigation.startMessage(for: result, simulated: true), interrupt: true)
                }
            } else if let replay = navigation.matchedReplay {
                speak(replay, interrupt: true)
            }
            running = true
        }
    }

    private var routeCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            routeSummary
            routeActions
        }
        .padding(16)
        .tint(NavigationPalette.accent)
        .modifier(FloatingRoutePanel())
        .padding(.horizontal, 10)
        .padding(.bottom, 6)
    }

    private var routeSummary: some View {
        let rowLayout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 10))
        return VStack(alignment: .leading, spacing: 10) {
            rowLayout {
                Text(result.route.originName + " → " + result.route.destinationName)
                    .font(.headline).lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("路线详情") { showingRouteDetails = true }
                    .font(.subheadline)
                    .frame(minHeight: 44)
            }
            if alternatives.count > 1 {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: typeSize.isAccessibilitySize ? 1 : 2), spacing: 6) {
                    ForEach(alternatives.indices, id: \.self) { index in
                        Button { onSelect(index) } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Label(index == 0 ? "推荐路线" : "备选 \(index)",
                                      systemImage: selectedIndex == index ? "checkmark.circle.fill" : "circle")
                                    .font(.headline)
                                Text("约 \(max(1, Int(((alternatives[index].durationSeconds ?? 0) / 60).rounded()))) 分钟 · \(String(format: "%.1f", alternatives[index].distanceMeters / 1000)) 公里")
                                    .font(.subheadline)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                            .foregroundStyle(selectedIndex == index ? NavigationPalette.accent : Color.primary)
                            .background {
                                RoundedRectangle(cornerRadius: 12).fill(.thinMaterial)
                                if selectedIndex == index {
                                    RoundedRectangle(cornerRadius: 12).fill(NavigationPalette.accent.opacity(0.14))
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("routeOption\(index)")
                        .accessibilityAddTraits(selectedIndex == index ? .isSelected : [])
                        .disabled(rerouting)
                    }
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if alternatives.count <= 1, let seconds = result.durationSeconds {
                    Text("约 \(max(1, Int((seconds / 60).rounded()))) 分钟")
                        .font(.system(.title3, design: .rounded, weight: .bold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
                if alternatives.count <= 1 {
                    Text(String(format: "%.2f 公里", result.distanceMeters / 1000))
                }
                if !result.isVerifiedLocalRoute {
                    Text(result.blockerCount > 0 ? "\(result.blockerCount) 个待避让点" : "路线待复核")
                        .foregroundStyle(.orange)
                } else {
                    Text("已通过避让复核").foregroundStyle(.green)
                }
            }.font(.footnote).foregroundStyle(.secondary)
            if let delay = result.congestionSeconds, delay > 0 {
                Text("预计延误约 \(Int(ceil(delay / 60))) 分钟").font(.footnote)
            }
            if result.isVerifiedLocalRoute {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        let road = result.roadNames?.dropFirst().first ?? ""
                        Text(road.isEmpty ? "驾车起点" : "驾车起点 · " + road).font(.subheadline).lineLimit(1)
                        if let gap = result.originGapNotice { Text(gap).font(.caption).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    Button("更换出口", action: onChooseExit).disabled(rerouting)
                }
            }
            if !result.isVerifiedLocalRoute {
                Text("导入路线仅供预览。请用本地路网重新规划并通过避让复核。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if returning { ProgressView("正在规划返航路线…") }
            if let rerouteError { Text(rerouteError).font(.footnote).foregroundStyle(.red) }
        }
    }

    private var routeActions: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                startNavigationButton
                Spacer(minLength: 0)
                simulationControl
                returnControl
            }
            VStack(alignment: .leading, spacing: 8) {
                startNavigationButton
                HStack(spacing: 8) {
                    simulationControl
                    returnControl
                }
            }
        }
    }

    private var startNavigationButton: some View {
        Button {
            guard result.isVerifiedLocalRoute else { return }
            live = true
            showsOverview = false
            browsingMap = false
            navigation = LiveRouteNavigation()
            trafficAlerts = .init()
            speak(LiveRouteNavigation.startMessage(for: result), interrupt: true)
            location.locate(forNavigation: true, continueInBackground: backgroundNavigation)
            if let fix = liveFix { receiveNavigationFix(fix) }
        } label: {
            Label("开始导航", systemImage: "location.fill")
                .font(.headline)
                .foregroundStyle(rerouting || !result.isVerifiedLocalRoute ? Color.secondary : NavigationPalette.onAccent)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(rerouting || !result.isVerifiedLocalRoute ? NavigationPalette.controlFill : NavigationPalette.accent,
                            in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(rerouting || !result.isVerifiedLocalRoute)
    }

    private var routeDetailsSheet: some View {
        AppSheet(title: "路线详情", closeTitle: "完成", onClose: { showingRouteDetails = false }) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let notice = result.originGapNotice {
                        Label(notice, systemImage: "point.bottomleft.forward.to.point.topright.scurvepath")
                    }
                    if let notice = result.destinationGapNotice {
                        Label(notice, systemImage: "mappin.and.ellipse")
                    }
                    maneuverCard
                    if !driving, !rerouting, let guide = previewLaneGuidance {
                        NavigationLaneCard(guide: guide)
                    }
                    trafficLegend
                    if let steps = result.guidanceSteps, !steps.isEmpty {
                        Text("重要路口 · 距起点").font(.headline)
                        LazyVStack(alignment: .leading, spacing: 12) {
                            ForEach(steps.indices, id: \.self) { index in
                                let step = steps[index]
                                Label {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text("\(Int(step.distance.rounded())) 米  \(step.instruction)")
                                        if !step.detail.isEmpty {
                                            Text(step.detail).font(.subheadline).foregroundStyle(.secondary)
                                        }
                                    }
                                } icon: {
                                    Image(systemName: guidanceSymbol(step))
                                }
                            }
                        }
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }

        }
    }

    private var previewJunction: RouteResult.Junction? {
        guard let progress else { return nil }
        return result.junctions?.first {
            let remaining = $0.distance - progress
            return ($0.isRelevant || $0.laneCount != nil) && (5...350).contains(remaining) && !result.insideRoundabout($0.distance)
        }
    }

    private var previewLaneGuidance: RouteResult.LaneGuidance? {
        guard let junction = previewJunction, let progress else { return nil }
        return .init(lanes: junction.lanes, remaining: junction.distance - progress, laneCount: junction.laneCount)
    }

    @ViewBuilder
    private func junctionGuidance(at progress: Double) -> some View {
        let junction = previewLaneGuidance == nil ? previewJunction : nil
        let signal = result.trafficSignals?.first { (5...350).contains($0 - progress) }
        if junction != nil || signal != nil {
            VStack(alignment: .leading, spacing: 5) {
                if let junction {
                    let step = result.guidanceSteps?.first { abs($0.distance - junction.distance) < 0.01 }
                    let action = step?.instruction ?? junction.guidanceDirection
                    let title = action.map { "前方 \(Int(ceil(junction.distance - progress))) 米 · \($0)" }
                        ?? "前方 \(Int(ceil(junction.distance - progress))) 米路口 · \(junction.branches.count) 条可驶出道路"
                    if !driving {
                        Text(title).font(.footnote.weight(.medium))
                    }
                    ViewThatFits(in: .horizontal) {
                        if !driving {
                            HStack(spacing: 4) {
                                ForEach(Array(junction.branches.enumerated()), id: \.offset) { _, branch in
                                    let direction = branch.selected ? (action ?? branch.direction) : branch.direction
                                    let symbol = branch.selected ? step.map(guidanceSymbol) : nil
                                    Label(direction, systemImage: symbol ?? turnSymbol(direction))
                                        .font(.footnote.weight(branch.selected ? .bold : .medium))
                                        .padding(.horizontal, 9)
                                        .padding(.vertical, 6)
                                        .foregroundStyle(branch.selected ? NavigationPalette.onAccent : .secondary)
                                        .background(branch.selected ? NavigationPalette.accent
                                                    : Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 9))
                                        .accessibilityAddTraits(branch.selected ? .isSelected : [])
                                }
                            }
                        }
                        HStack(spacing: 4) {
                            ForEach(Array(junction.branches.enumerated()), id: \.offset) { _, branch in
                                let direction = branch.selected ? (action ?? branch.direction) : branch.direction
                                let symbol = branch.selected ? step.map(guidanceSymbol) : nil
                                Image(systemName: symbol ?? turnSymbol(direction))
                                    .font(.footnote.weight(.bold))
                                    .padding(6)
                                    .foregroundStyle(branch.selected ? NavigationPalette.onAccent : .secondary)
                                    .background(branch.selected ? NavigationPalette.accent
                                                : Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 9))
                                    .accessibilityLabel(direction)
                                    .accessibilityAddTraits(branch.selected ? .isSelected : [])
                            }
                        }
                    }
                }
                if let signal {
                    Label {
                        Text("信号灯 · \(Int(ceil(signal - progress))) 米")
                    } icon: {
                        VStack(spacing: 1) {
                            Circle().fill(.red)
                            Circle().fill(.yellow)
                            Circle().fill(.green)
                        }
                        .frame(width: 5, height: 17)
                        .padding(2)
                        .background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 3))
                        .accessibilityHidden(true)
                    }
                    .font(driving ? .headline : .footnote.weight(.medium))
                    .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func options(titled: Bool) -> some View {
        Menu {
            if driving {
                if !showsOverview && !browsingMap {
                    Button("全程概览", systemImage: "point.topleft.down.to.point.bottomright.curvepath") {
                        showsOverview = true
                    }
                }
                if live && location.sensors.active {
                    Button("方向与运动", systemImage: "gyroscope") { showingDirection = true }
                }
                if live, navigation.state != .arrived, !rerouting, !RoadFenceStore.shared.outside {
                    Button("从当前位置重新规划避让路线", systemImage: "arrow.clockwise") {
                        guard let fix = liveFix else { return }
                        speak("正在从当前位置重新规划避让路线。", interrupt: true, alert: true)
                        onReroute(fix)
                    }
                    .disabled(liveFix == nil)
                }
            }
            if result.isVerifiedLocalRoute {
                Button("加入常用路线", systemImage: "star", action: onSaveFavorite)
                    .disabled(rerouting)
                    .accessibilityIdentifier("saveFavoriteRoute")
            }
            if driving, let progress, let road = currentRoadName(at: progress) {
                Button(road, systemImage: "speaker.wave.2") {
                    speak("当前沿\(road)行驶。")
                }
                .disabled(soundMode != .guidance || rerouting)
                .accessibilityLabel("播报当前道路：\(road)")
                .accessibilityIdentifier("currentRoad")
            }
            if !live {
                Picker("模拟速度", selection: $speed) {
                    Text("1 倍").tag(1.0)
                    Text("5 倍").tag(5.0)
                    Text("15 倍").tag(15.0)
                }
            }
            Button("语音设置", systemImage: "speaker.wave.2") {
                NavigationVoice.stop(speech)
                showingVoiceSettings = true
            }
            Toggle("腾讯实时路况", isOn: $showTraffic)
            if !result.points.isEmpty {
                Button("点位复核 · \(result.points.count) 个点") { showingPoints = true }
            }
            if let data = try? RouteDocument.export(result) {
                ShareLink(item: RouteDocument(data: data), preview: SharePreview("SmartMap 路线 JSON")) {
                    Label("导出路线 JSON", systemImage: "square.and.arrow.up")
                }
            }
        } label: {
            if titled {
                Image(systemName: "slider.horizontal.3")
                    .modifier(MapControlLayout())
                    .accessibilityLabel("导航设置")
            } else {
                Label("路线选项", systemImage: "ellipsis.circle")
            }
        }
        .sheet(isPresented: $showingPoints) {
            AppSheet(title: "点位复核", closeTitle: "完成", onClose: { showingPoints = false }) {
                List(Array(result.points.enumerated()), id: \.offset) { _, point in
                    Label {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(point.name ?? "点位").font(.headline)
                            Text(point.reviewReason ?? (point.matched ? "待避让" : "供复核"))
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    } icon: {
                        Image(systemName: point.matched ? "exclamationmark.triangle.fill" : "camera.fill")
                            .foregroundStyle(point.matched ? Color.red : .indigo)
                    }
                    .padding(.vertical, 4)
                    if let id = point.id {
                        NavigationLink("车友评论") { PointComments(id: id) }
                    }
                }
                .listStyle(.insetGrouped)
            }
        }
    }

    private func pause() {
        running = false
        if speech.isSpeaking { navigation.interrupted() }
        NavigationVoice.stop(speech)
    }

    private func announce(_ frame: LiveRouteNavigation.Cue, text: String?) {
        guard navigationActive, !rerouting, soundMode != .muted else { return }
        let isAlert = frame.arrived == true || frame.offRoute == true
        if let text, frame.prompt != nil || !speech.isSpeaking, soundMode.allows(alert: isAlert) {
            speak(text, interrupt: frame.prompt != nil, alert: isAlert)
            return
        }
        guard !speech.isSpeaking, !showingVoiceSettings, live || speed == 1,
              navigation.matchedReplay != nil, frame.prompt == nil, frame.laneAlert?.isEmpty != false,
              let progress = frame.progress, (frame.turnAt ?? track.length) - progress > 400 else { return }
        if let turn = frame.turnAt, soundMode == .guidance {
            // Leave space for the two common advance cue distances.
            let meters = turn - progress
            if (500...650).contains(meters) || (1000...1150).contains(meters) { return }
        }
        guard let traffic = visibleTraffic,
              let alert = trafficAlerts.next(in: traffic, progress: progress, until: frame.turnAt, now: .now) else { return }
        speak(alert, alert: true)
    }

    private func speak(_ text: String, interrupt: Bool = false, alert: Bool = false) {
        guard soundMode.allows(alert: alert), navigationActive else { return }
        NavigationVoice.play(text, rate: voiceRate, using: speech, interrupt: interrupt)
    }
}

private struct PointComments: View {
    let id: String
    @State private var comments: [RouteDataUpdates.Comment]?
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        List {
            if let comments {
                if comments.isEmpty { Text("还没有评论") }
                ForEach(Array(comments.enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.author).font(.headline)
                        Text(item.time).font(.caption).foregroundStyle(.secondary)
                        Text(item.body)
                    }
                }
            } else if let error {
                Text(error)
                Button("重新加载") { retry += 1 }
            } else {
                ProgressView("正在读取车友评论…")
            }
        }
        .navigationTitle("车友评论")
        .task(id: retry) {
            error = nil
            do { comments = try await RouteDataUpdates.comments(for: id) }
            catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
}
