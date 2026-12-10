import SwiftUI
import AVFoundation
import CoreLocation

struct RouteOverview: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let result: RouteResult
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
    @State private var checkingLiveStart = false
    @State private var navigation = LiveRouteNavigation()
    let rerouting: Bool
    let rerouteError: String?
    let returning: Bool
    let onSaveFavorite: () -> Void
    let onReturn: ((CurrentLocation.Fix?) -> Void)?
    @State private var returnNeedsLocation = false
    let onReroute: (CurrentLocation.Fix) -> Void
    let onBack: () -> Void
    let track: RouteTrack
    @State private var distance = 0.0
    @State private var speed = 5.0
    @State private var running = false
    @State private var simulating = false
    @State private var showsOverview = false
    @State private var browsingMap = false
    @State private var recenterCamera = 0
    @AppStorage(NavigationVoice.enabledKey) private var voice = true
    @State private var simulationGuidance = ManeuverSpeech()
    @AppStorage(NavigationVoice.rateKey) private var voiceRate = NavigationVoice.normalRate
    @State private var showingVoiceSettings = false
    @State private var speech = NavigationVoice.makeSynthesizer(tracePlayback: true)
    @State private var showingPoints = false
    @State private var showingRouteDetails = false
    @State private var roadLabels: [CustomRoute.Point: TencentRoadLabels] = [:]
    @AppStorage("smartmap.showTraffic") private var showTraffic = true
    @State private var routeTraffic: RouteTraffic?
    @State private var trafficChecked = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    private let simulationSpeedKPH = 50.0

    init(result: RouteResult, alternatives: [RouteResult], selectedIndex: Int, onSelect: @escaping (Int) -> Void, mapKey: String, nativeKey: String, mapSession: TencentMapSession, location: CurrentLocation,
         cameraMarkers: [NavigationMapMarker],
         backgroundNavigation: Bool, plannedLiveOrigin: CustomRoute.Point?, rerouting: Bool, rerouteError: String?,
         returning: Bool, onSaveFavorite: @escaping () -> Void, onReturn: ((CurrentLocation.Fix?) -> Void)?, onReroute: @escaping (CurrentLocation.Fix) -> Void,
         onBack: @escaping () -> Void) {
        self.result = result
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

    private var mapPose: RoutePose? {
        if !live { return simulating ? track.drivingPose(at: distance) : track.pose(at: distance) }
        if let progress { return track.drivingPose(at: progress) }
        return liveFix.map(RoutePose.live)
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
        let reviewMarkers: [NavigationMapMarker] = result.points.filter { $0.matched || cameraMarkers.isEmpty }.map { point in
            let label = point.matched ? "待避让" : "供复核"
            return .init(point: .init(latitude: point.latitude, longitude: point.longitude),
                         title: "\(label) · \(point.name ?? "点位")",
                         symbol: point.matched ? "exclamationmark.triangle.fill" : "camera.fill")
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
        for signal in result.trafficSignals ?? [] where window.contains(signal) {
            landmarks.append(.init(distance: signal, title: "信号灯", symbol: nil, priority: 2))
        }
        for junction in result.junctions ?? [] where junction.isRelevant && window.contains(junction.distance) {
            let direction = junction.guidanceDirection ?? junction.selectedDirection ?? "路口"
            let road = junction.name ?? junction.connection.flatMap { $0.roadName.isEmpty ? nil : $0.roadName }
            let title = road.map { "\($0) · \(direction)" }
                ?? (junction.guidanceDirection != nil ? direction : "路口 · \(direction)")
            let symbol = direction == "直行" ? "signpost.right.fill" : turnSymbol(direction)
            landmarks.append(.init(distance: junction.distance, title: title, symbol: symbol,
                                   priority: junction.guidanceDirection != nil ? 4 : 1))
        }
        for turn in result.turns where window.contains(turn.distance) && turn.direction != "直行" {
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

    var body: some View {
        TencentRoutePreview(route: result.route, pose: mapPose,
                            key: mapKey, nativeKey: nativeKey, session: mapSession,
                            followsLocation: driving && !showsOverview && !browsingMap,
                            headingUp: driving && !showsOverview, showsTraffic: showTraffic,
                            recenterToken: recenterCamera, guidanceMarkers: guidanceMarkers, cameraMarkers: cameraMarkers, traffic: visibleTraffic,
                            showsFenceWarning: !driving,
                            onCameraGesture: {
                                guard driving, !showsOverview else { return }
                                browsingMap = true
                            })
            .safeAreaInset(edge: .top, spacing: 0) {
                if driving {
                    maneuverCard
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                }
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
                distance = min(track.length, distance + min(seconds, 0.25) * speed * simulationSpeedKPH / 3.6)
                if voice, let prompt = simulationGuidance.prompt(on: result, progress: distance,
                                                                 speed: speed * simulationSpeedKPH / 3.6) {
                    speak(prompt, interrupt: true)
                }
                if distance >= track.length {
                    running = false
                    speak(ManeuverSpeech.arrival(for: result), interrupt: true)
                    return
                }
            }
        }
        .task(id: live) {
            guard live else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                if liveFix == nil { waitForNavigationFix() }
            }
        }
        .onReceive(location.$latest) { fix in
            guard live else { return }
            if returnNeedsLocation, !rerouting, let onReturn, location.hasPreciseLocation,
               let fix, fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge) {
                returnNeedsLocation = false
                NavigationVoice.stop(speech)
                onReturn(fix)
            } else if let fix {
                receiveNavigationFix(fix)
            } else {
                waitForNavigationFix()
            }
        }
        .onChange(of: result.route.coordinates) { _, _ in
            navigation = LiveRouteNavigation(announcesDeparture: !live || navigation.announcesDeparture)
            simulationGuidance = ManeuverSpeech()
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
        .sheet(isPresented: $showingRouteDetails) { routeDetailsSheet }
        .sheet(isPresented: $showingVoiceSettings) {
            AppSheet(title: "导航语音", closeTitle: "完成", onClose: { showingVoiceSettings = false }) {
                Form { NavigationVoiceSettings() }
            }
        }
        .onChange(of: voice) { _, enabled in
            if !enabled { NavigationVoice.stop(speech) }
        }
        .onDisappear {
            pause()
            if live { location.stop() }
        }
    }

    private func receiveNavigationFix(_ fix: CurrentLocation.Fix) {
        guard result.isVerifiedLocalRoute, !rerouting else { return }
        guard location.hasPreciseLocation else { waitForNavigationFix(); return }
        if checkingLiveStart, fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge) {
            checkingLiveStart = false
            if let origin = plannedLiveOrigin {
                let latitude = fix.point.latitude
                let scale = 111_195 * cos(latitude * .pi / 180)
                let movement = hypot((fix.point.longitude - origin.longitude) * scale,
                                     (latitude - origin.latitude) * 111_195)
                if movement >= 35 {
                    onReroute(fix)
                    return
                }
            }
        }
        let previous = navigation.state
        #if DEBUG
        let receivedAt = Date()
        #endif
        let text = navigation.update(fix, track: track, route: result,
                                     announceTurns: voice && !rerouting && scenePhase == .active)
        if scenePhase == .active, !RoadFenceStore.shared.outside, navigation.takeAutomaticReroute(for: fix) {
            NavigationVoice.stop(speech)
            speak("已偏航，正在从当前位置重新规划避让路线。", interrupt: true)
            onReroute(fix)
            return
        }
        if let text {
            #if DEBUG
            NavigationVoice.trace.debug("Guidance fix=\(fix.timestamp.timeIntervalSince1970) received=\(receivedAt.timeIntervalSince1970) ready=\(Date().timeIntervalSince1970) routeMeters=\(navigation.activeDistance ?? -1) accuracy=\(fix.accuracy)")
            #endif
            speak(text, interrupt: true)
        } else if previous == .onRoute && navigation.state != .onRoute {
            NavigationVoice.stop(speech)
        }
        if navigation.state == .arrived { location.stop() }
    }

    private func waitForNavigationFix() {
        guard navigation.state != .arrived else { return }
        navigation.waitForFix()
        NavigationVoice.stop(speech)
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
        case .waiting: return "等待定位…"
        case .offRoute: return "已偏航"
        case .arrived: return "已到达"
        case .onRoute: return "沿路线行驶"
        }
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
        } else if live {
            Text(liveStatus).font(.title2.bold())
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
            Text(distance >= track.length ? "已到达" : "继续直行").font(.title2.bold())
        } else {
            Text("沿规划路线行驶").font(.headline)
        }
    }

    private var maneuverCard: some View {
        let labels = roadLabelLocation.flatMap { roadLabels[$0] }
        let tencentTitle = labels?.intersection ?? labels?.street
        let localTitle = nextManeuver?.roadName
        let roadTitle = tencentTitle ?? localTitle.flatMap { $0.isEmpty ? nil : $0 }
        return NavigationManeuverCard(roadTitle: driving ? nil : roadTitle,
                                      showsTencentAttribution: tencentTitle != nil,
                                      driving: driving) {
            if !rerouting, let maneuver = nextManeuver, let progress {
                let direction = maneuver.roadTransition.flatMap { transition in
                    maneuver.direction == "驶入\(transition)" ? nil : "\(maneuver.direction)，驶入\(transition)"
                } ?? maneuver.direction
                ManeuverInstruction(meters: maneuver.distance - progress, direction: direction,
                                    symbol: turnSymbol(maneuver.direction), onDarkPanel: driving)
            } else {
                drivingGuidance
            }
        } guidance: {
            if !rerouting, let progress, progress < track.length {
                if driving {
                    junctionGuidance(at: progress, within: 250)
                } else {
                    junctionGuidance(at: progress, within: 350)
                }
            }
        }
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
        .foregroundStyle(.secondary)
        .frame(minWidth: 42)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(live ? "车速" : "模拟车速") \(displaySpeed) 公里每小时")
        .accessibilityIdentifier("navigationSpeed")
        .allowsHitTesting(false)
    }

    private var navigationFooter: some View {
        VStack(spacing: 9) {
            if showsOverview || browsingMap {
                Button {
                    showsOverview = false
                    browsingMap = false
                    recenterCamera += 1
                } label: {
                    Label("继续导航", systemImage: "location.fill")
                        .font(.title2.bold())
                        .frame(maxWidth: .infinity, minHeight: 56)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("resumeNavigation")
            }
            tripEstimate
            HStack(spacing: 8) {
                Button {
                    exitNavigation()
                } label: {
                    Image(systemName: "xmark")
                        .modifier(MapControlLayout(large: driving))
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("退出导航")
                Spacer(minLength: 0)
                speedBadge
                returnControl
                options(titled: true)
            }
            ProgressView(value: progress ?? 0, total: max(1, track.length))
                .accessibilityLabel("路线进度")
                .accessibilityIdentifier("navigationProgress")
            if simulating { simulationControl }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomControlsLayout())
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
                    return
                }
                returnNeedsLocation = false
                if simulating { pause() }
                NavigationVoice.stop(speech)
                onReturn(liveFix)
            } label: {
                Image(systemName: returnNeedsLocation ? "xmark" : "arrow.uturn.backward")
                    .modifier(MapControlLayout(large: driving))
            }
            .buttonStyle(.plain)
            .disabled(rerouting)
            .accessibilityLabel(returnNeedsLocation ? "取消等待定位返航" : "一键返航")
            .accessibilityIdentifier("returnToOrigin")
        }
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
            Text(seconds.flatMap { $0 > 0 ? Date.now.addingTimeInterval($0) : nil }.map {
                "预计 \($0.formatted(.dateTime.hour().minute())) 到达"
            } ?? "—")
            .font(.footnote.monospacedDigit())
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("navigationTripEstimate")
    }

    private func exitNavigation() {
        returnNeedsLocation = false
        pause()
        if live { location.stop() }
        live = false
        checkingLiveStart = false
        simulating = false
        showsOverview = false
        browsingMap = false
        distance = 0
        simulationGuidance = ManeuverSpeech()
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
                Label(title, systemImage: symbol)
                    .font(.title2.bold())
                    .frame(maxWidth: .infinity, minHeight: 56)
            }
            .buttonStyle(.borderedProminent)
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
            if distance >= track.length { distance = 0; simulationGuidance = ManeuverSpeech() }
            if !simulating {
                showsOverview = false
                browsingMap = false
            }
            simulating = true
            if starting && voice {
                let direction = simulationGuidance.prompt(on: result, progress: distance,
                                                          speed: speed * simulationSpeedKPH / 3.6)
                speak("开始模拟导航。" + (direction ?? ""))
            }
            running = true
        }
    }

    private var routeCard: some View {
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
            if alternatives.count == 2 {
                rowLayout {
                    ForEach(alternatives.indices, id: \.self) { index in
                        Button { onSelect(index) } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Label(index == 0 ? "推荐路线" : "方案 2",
                                      systemImage: selectedIndex == index ? "checkmark.circle.fill" : "circle")
                                    .font(.headline)
                                Text("约 \(max(1, Int(((alternatives[index].durationSeconds ?? 0) / 60).rounded()))) 分钟 · \(String(format: "%.1f", alternatives[index].distanceMeters / 1000)) 公里")
                                    .font(.subheadline)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                            .foregroundStyle(selectedIndex == index ? NavigationPalette.accent : Color.primary)
                            .background {
                                RoundedRectangle(cornerRadius: 12).fill(NavigationPalette.controlFill)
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
                if alternatives.count != 2, let seconds = result.durationSeconds {
                    Text("约 \(max(1, Int((seconds / 60).rounded()))) 分钟")
                        .font(.system(.title3, design: .rounded, weight: .bold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
                if alternatives.count != 2 {
                    Text(String(format: "%.2f 公里", result.distanceMeters / 1000))
                }
                if !result.isVerifiedLocalRoute {
                    Text(result.blockerCount > 0 ? "\(result.blockerCount) 个待避让点" : "路线待复核")
                        .foregroundStyle(.orange)
                } else {
                    Text("已通过避让复核").foregroundStyle(.green)
                }
            }.font(.footnote).foregroundStyle(.secondary)
            if !result.isVerifiedLocalRoute {
                Text("导入路线仅供预览。请用本地路网重新规划并通过避让复核。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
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
            if returning { ProgressView("正在规划返航路线…") }
            if let rerouteError { Text(rerouteError).font(.footnote).foregroundStyle(.red) }
        }
        .padding(16)
        .tint(NavigationPalette.accent)
        .modifier(MapBottomControlsLayout())
    }

    private var startNavigationButton: some View {
        Button {
            guard result.isVerifiedLocalRoute else { return }
            live = true
            checkingLiveStart = plannedLiveOrigin != nil
            showsOverview = false
            browsingMap = false
            navigation = LiveRouteNavigation()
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
                    trafficLegend
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }

        }
    }

    @ViewBuilder
    private func junctionGuidance(at progress: Double, within meters: Double) -> some View {
        let canShow = !live || navigation.state == .onRoute
        let junction = result.junctions?.first {
            let remaining = $0.distance - progress
            return $0.isRelevant && remaining >= 5 && remaining <= meters
        }
        let signal = result.trafficSignals?.first {
            let remaining = $0 - progress
            return remaining >= 5 && remaining <= meters
        }
        if canShow && (junction != nil || signal != nil) {
            VStack(alignment: .leading, spacing: 5) {
                if let junction, let lanes = junction.lanes, !lanes.isEmpty {
                    laneGuidance(lanes, remaining: junction.distance - progress)
                } else if let junction {
                    let title = junction.guidanceDirection.map { "前方 \(Int(ceil(junction.distance - progress))) 米 · \($0)" }
                        ?? "前方 \(Int(ceil(junction.distance - progress))) 米路口 · \(junction.branches.count) 条可驶出道路"
                    if !driving {
                        Text(title).font(.footnote.weight(.medium))
                    }
                    ViewThatFits(in: .horizontal) {
                        if !driving {
                            HStack(spacing: 4) {
                                ForEach(Array(junction.branches.enumerated()), id: \.offset) { _, branch in
                                    let direction = branch.selected ? (junction.guidanceDirection ?? branch.direction) : branch.direction
                                    Label(direction, systemImage: turnSymbol(direction))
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
                                let direction = branch.selected ? (junction.guidanceDirection ?? branch.direction) : branch.direction
                                Image(systemName: turnSymbol(direction))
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

    private func laneGuidance(_ lanes: [RouteResult.Junction.Lane], remaining: Double) -> some View {
        let recommended = lanes.indices.filter { lanes[$0].selected }.map { String($0 + 1) }
        let recommendation = recommended.isEmpty ? "推荐车道未标注"
            : "走左起第 \(recommended.joined(separator: "、")) 车道"
        return VStack(alignment: .leading, spacing: 5) {
            if !driving {
                Text("前方 \(Int(ceil(remaining))) 米 · 同向 \(lanes.count) 车道")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            if !driving || !recommended.isEmpty {
                Text(recommendation)
                    .font(driving ? .title3.bold() : .subheadline.weight(.semibold))
                    .accessibilityIdentifier("recommendedLaneNumbers")
            }
            if driving && scenePhase == .active && !reduceMotion && !recommended.isEmpty {
                TimelineView(.animation(minimumInterval: 1.0 / 15.0)) { context in
                    let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
                    laneStrip(lanes, pulse: (1 - cos(2 * .pi * phase)) / 2)
                }
            } else {
                laneStrip(lanes, pulse: 0)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("laneGuidance")
    }

    private func laneStrip(_ lanes: [RouteResult.Junction.Lane], pulse: Double) -> some View {
        HStack(spacing: 1) {
            ForEach(Array(lanes.enumerated()), id: \.offset) { index, lane in
                VStack(spacing: 3) {
                    HStack(spacing: 1) {
                        if lane.directions.isEmpty {
                            Image(systemName: "minus")
                                .font(.footnote.weight(.semibold))
                        } else {
                            ForEach(lane.directions, id: \.self) { direction in
                                Image(systemName: turnSymbol(direction))
                                    .resizable()
                                    .scaledToFit()
                                    .frame(maxWidth: 19, maxHeight: 21)
                            }
                        }
                    }
                    .frame(height: 21)
                    Text("\(index + 1)")
                        .font(.caption2.monospacedDigit().bold())
                }
                .padding(.horizontal, 2)
                .frame(maxWidth: .infinity, minHeight: 47)
                .foregroundStyle(lane.selected ? .white : Color.white.opacity(0.68))
                .background {
                    if lane.selected {
                        Color(red: 0.10, green: 0.37, blue: 0.79)
                        Color.white.opacity(0.13 * pulse)
                    } else {
                        Color(red: 0.14, green: 0.23, blue: 0.37)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("左起第 \(index + 1) 车道，\(lane.directions.isEmpty ? "无转向标记" : lane.directions.joined(separator: "、"))")
                .accessibilityAddTraits(lane.selected ? .isSelected : [])
            }
        }
        .background(Color.white.opacity(0.24))
        .clipShape(RoundedRectangle(cornerRadius: 9))
        .environment(\.layoutDirection, .leftToRight)
    }

    @ViewBuilder
    private func laneArrow(_ direction: String) -> some View {
        switch direction {
        case "向左并道", "向右并道":
            LaneMergeArrow(left: direction == "向左并道")
                .stroke(style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
        case "向左移", "向右移", "方向未知":
            let symbol = switch direction {
            case "向左移": "arrow.left"
            case "向右移": "arrow.right"
            default: "questionmark"
            }
            Image(systemName: symbol).resizable().scaledToFit()
        case "下个路口右转":
            VStack(spacing: 0) {
                Image(systemName: "arrow.turn.up.right").resizable().scaledToFit()
                Text("2").font(.system(size: 7, weight: .semibold))
            }
        default:
            Image(systemName: turnSymbol(direction)).resizable().scaledToFit()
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
                if live, navigation.state == .offRoute, !rerouting {
                    Button("从当前位置重新规划避让路线", systemImage: "arrow.clockwise") {
                        guard let fix = liveFix else { return }
                        speak("正在从当前位置重新规划避让路线。", interrupt: true)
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
                    speak(ManeuverSpeech.currentRoadPrompt(road))
                }
                .disabled(!voice)
                .accessibilityLabel("播报当前道路：\(road)")
                .accessibilityIdentifier("currentRoad")
            }
            Picker("模拟速度", selection: $speed) {
                Text("1 倍").tag(1.0)
                Text("5 倍").tag(5.0)
                Text("15 倍").tag(15.0)
            }
            Toggle("语音播报", isOn: $voice)
            Button("语音设置", systemImage: "speaker.wave.2") {
                NavigationVoice.stop(speech)
                showingVoiceSettings = true
            }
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
                    .modifier(MapControlLayout(large: driving))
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
                }
                .listStyle(.insetGrouped)
            }
        }
    }

    private func pause() {
        running = false
        NavigationVoice.stop(speech)
    }

    private func speak(_ text: String, interrupt: Bool = false) {
        guard voice, scenePhase == .active else { return }
        NavigationVoice.play(text, rate: voiceRate, using: speech, interrupt: interrupt)
    }
}
