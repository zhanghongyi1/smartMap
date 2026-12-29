import Foundation
import JavaScriptCore

enum NavigationSoundMode: String, CaseIterable {
    case guidance = "完整语音", alerts = "仅提醒", muted = "静音"

    var symbol: String {
        switch self {
        case .guidance: "speaker.wave.2.fill"
        case .alerts: "bell.fill"
        case .muted: "speaker.slash.fill"
        }
    }

    func allows(alert: Bool) -> Bool {
        self == .guidance || (self == .alerts && alert)
    }
}

/// JavaScriptCore stays on the main actor for the lifetime of the navigation session.
/// Only a JSON weight snapshot crosses into the background planner.
@MainActor
struct LiveRouteNavigation {
    enum State { case waiting, onRoute, offRoute, arrived }
    enum MapWarning { case prepare, urgent }

    struct Cue: Decodable {
        struct Maneuver: Decodable {
            let direction: String
            let instruction: String
            let road: String
        }
        struct Ahead: Decodable {
            struct Crossing: Decodable { let name: String; let meters: Int }
            let current: String
            let crossing: Crossing?
            let after: String
            let road: String
            let junction: String
        }
        struct Motion: Decodable { let heading: Double; let speed: Double }
        let maneuver: Maneuver?
        let ahead: Ahead?
        let turnAt: Double?
        let text, prompt, reminder, replay, laneAlert: String?
        let progress, remainingSeconds, bearing: Double?
        let position: CustomRoute.Point?
        let departureFix: Motion?
        let arrived, waitingForMatch, awaitingDeparture, offRoute, reroute: Bool?
        let lanes: [RouteResult.Junction.Lane]?
        let laneCount: Int?
        let branches: [RouteResult.Junction.Branch]?
        let junctionMeters, signalMeters: Double?

        func automaticSpeech(includeReminders: Bool) -> String? {
            prompt ?? (includeReminders ? reminder : nil)
        }

        var pose: RoutePose? {
            guard let point = position, let bearing else { return nil }
            return .live(.init(point: point, accuracy: 1, motion: ["heading": bearing], timestamp: .now))
        }

        var turn: RouteResult.Turn? {
            guard let maneuver, let turnAt else { return nil }
            return .init(distance: turnAt, direction: maneuver.direction, roadName: maneuver.road)
        }
    }

    private static let runtime: JSContext? = {
        guard let context = JSContext() else { return nil }
        do {
            try SharedJS.install(["engine/route-planner", "utils/spoken-guidance", "guide-voice/index",
                                  "utils/road-ahead", "utils/departure", "utils/road-weights",
                                  "utils/navigation", "ios"], in: context)
            return context
        } catch { return nil }
    }()

    static func weights() -> String {
        runtime?.evaluateScript("modules.ios.weights()")?.toString() ?? "{}"
    }

    static func inferredHeading(previous: CurrentLocation.Fix, point: CustomRoute.Point, accuracy: Double,
                                speed: Double, timestamp: Date) -> Double? {
        let from = ["latitude":previous.point.latitude, "longitude":previous.point.longitude,
                    "accuracy":previous.accuracy, "timestamp":previous.timestamp.timeIntervalSince1970 * 1000]
        let to = ["latitude":point.latitude, "longitude":point.longitude, "accuracy":accuracy,
                  "speed":speed, "timestamp":timestamp.timeIntervalSince1970 * 1000]
        let infer = runtime?.evaluateScript("(to,from) => modules.navigation.planningHeading(modules.navigation.withMotion(to,from))")
        guard let value = infer?.call(withArguments: [to,from]), value.isNumber else { return nil }
        return value.toDouble()
    }

    private let confirmDeparture: Bool
    init(confirmDeparture: Bool = true) {
        self.confirmDeparture = confirmDeparture
    }

    static func startMessage(for route: RouteResult, simulated: Bool = false) -> String {
        let title = simulated ? "开始模拟导航。" : "开始导航。"
        let name = route.route.destinationName.trimmingCharacters(in: .whitespacesAndNewlines)
        // Map selections and imported routes can use a coordinate pair as the name.
        let named = !name.isEmpty && name.count <= 16 && !["当前位置", "地图选点", "终点"].contains(name)
            && name.rangeOfCharacter(from: .letters) != nil
        let introduction = named ? title + "前往\(name)。" : title
        let meters = route.distanceMeters
        guard meters.isFinite, meters > 0 else { return introduction }
        let distance = meters >= 1000
            ? (meters / 1000).formatted(.number.precision(.fractionLength(0...1))) + "公里"
            : "\(Int(ceil(meters)))米"
        let trip = introduction + "全程约" + distance
        guard let seconds = route.durationSeconds, seconds.isFinite, seconds > 0 else { return trip + "。" }
        return trip + "，预计\(Int(ceil(seconds / 60)))分钟。"
    }
    private var step: JSValue?
    private var lastFixAt: Date?
    private var hasRouteMatch = false
    private var needsGuidance = true
    private var pendingReroute = false

    private(set) var state: State = .waiting
    private(set) var cue: Cue?
    private(set) var failure: String?
    var activeDistance: Double? { cue?.progress }

    mutating func requestFreshGuidance() {
        needsGuidance = true
    }

    private var matchedCue: Cue? {
        guard state == .onRoute, let cue, cue.awaitingDeparture != true,
              cue.reroute != true else { return nil }
        // Simulation has no device fixes. Live guidance needs a fresh route match
        // even during the brief grace period before rerouting is confirmed.
        if let lastFixAt, !hasRouteMatch || abs(lastFixAt.timeIntervalSinceNow) > 3 { return nil }
        return cue
    }

    var matchedReplay: String? { matchedCue?.replay }

    func prefersSymbols(in mode: NavigationSoundMode) -> Bool {
        mode == .guidance && matchedReplay?.isEmpty == false
    }

    // Always use the same fresh match as the voice and lane guidance. A confirmation of
    // departure, an old fix or an unmarked lane count alone cannot predict a maneuver.
    var mapWarning: MapWarning? {
        if state == .offRoute || failure != nil { return .urgent }
        guard let frame = matchedCue else { return nil }
        if let at = frame.turnAt, let progress = frame.progress, let turn = frame.maneuver,
           turn.direction != "直行", at >= progress {
            if at - progress <= 40 { return .urgent }
            if at - progress <= 150 { return .prepare }
        }
        if laneAlert != nil { return .prepare }
        if let guide = laneGuidance, let meters = guide.meters, meters <= 150,
           !guide.recommended.isEmpty, guide.recommended.count < guide.lanes.count { return .prepare }
        return nil
    }

    var laneAlert: String? {
        guard let warning = matchedCue?.laneAlert, !warning.isEmpty else { return nil }
        return warning
    }

    var laneGuidance: RouteResult.LaneGuidance? {
        guard let cue = matchedCue else { return nil }
        return .init(lanes: cue.lanes, remaining: cue.junctionMeters, laneCount: cue.laneCount)
    }

    func displayedLanes(on route: RouteResult, track: RouteTrack) -> RouteResult.LaneGuidance? {
        if let laneGuidance { return laneGuidance }
        guard let progress = matchedCue?.progress,
              let count = route.roadSection(at: progress, distances: track.distances)?.laneCount else { return nil }
        return .init(currentLaneCount: count)
    }

    @discardableResult
    mutating func waitForFix() -> Bool {
        guard state != .arrived else { return false }
        let lostMatch = state == .onRoute
        if lostMatch { needsGuidance = true }
        state = .waiting
        cue = nil
        return lostMatch
    }

    func interrupted() { _ = step?.call(withArguments: ["interrupt"]) }

    private mutating func advance(_ input: Any, on route: RouteResult, live: Bool, rate: Double, voiceRate: Double) -> Cue? {
        guard failure == nil else { return nil }
        do {
            guard let context = Self.runtime else { throw CocoaError(.fileNoSuchFile) }
            if step == nil {
                let json = String(decoding: try JSONEncoder().encode(route), as: UTF8.self)
                step = context.evaluateScript("modules.ios.createSession")?.call(withArguments: [json, live, confirmDeparture])
            }
            guard let output = step?.call(withArguments: [input, rate, voiceRate]),
                  context.exception == nil, !output.isUndefined else { throw CocoaError(.coderInvalidValue) }
            if output.isNull { return nil }
            guard let json = output.toString() else { throw CocoaError(.coderInvalidValue) }
            let frame = try JSONDecoder().decode(Cue.self, from: Data(json.utf8))
            cue = frame
            state = frame.arrived == true ? .arrived : frame.offRoute == true ? .offRoute :
                frame.waitingForMatch == true ? .waiting : .onRoute
            return frame
        } catch {
            waitForFix()
            failure = "导航引擎不可用，请退出后重新规划。"
            return nil
        }
    }

    mutating func simulate(_ route: RouteResult, elapsedMS: Double, rate: Double, voiceRate: Double) -> Cue? {
        advance(elapsedMS, on: route, live: false, rate: rate, voiceRate: voiceRate)
    }

    mutating func update(_ fix: CurrentLocation.Fix, route: RouteResult, voiceRate: Double,
                         includeReminders: Bool = true, speechBusy: Bool = false) -> String? {
        guard state != .arrived, lastFixAt.map({fix.timestamp > $0}) ?? true else { return nil }
        guard fix.isUsableForNavigation(maximumAge: CurrentLocation.liveFixMaximumAge) else {
            waitForFix()
            return nil
        }
        lastFixAt = fix.timestamp
        hasRouteMatch = false
        var input = ["latitude":fix.point.latitude, "longitude":fix.point.longitude, "accuracy":fix.accuracy,
                     "timestamp":fix.timestamp.timeIntervalSince1970 * 1000]
        input["speed"] = fix.speedMetersPerSecond ?? fix.motion?["speed"]
        input["heading"] = fix.motion?["heading"]
        guard let frame = advance(input, on: route, live: true, rate: 1, voiceRate: voiceRate) else { return nil }
        hasRouteMatch = fix.accuracy <= 30 && frame.progress != nil
        if state == .offRoute {
            needsGuidance = true
            if frame.reroute == true { pendingReroute = true }
        } else {
            pendingReroute = false
        }
        if needsGuidance, matchedCue != nil {
            // Wait for the startup / rerouting announcement to finish. Recompute
            // from the newest fix instead of queueing a stale distance.
            if speechBusy && frame.prompt == nil { return nil }
            needsGuidance = false
            return frame.prompt ?? frame.replay ?? frame.text
        }
        return frame.automaticSpeech(includeReminders: includeReminders)
    }

    mutating func automaticReroute(_ fix: CurrentLocation.Fix) -> CurrentLocation.Fix? {
        guard let frame = cue, lastFixAt == fix.timestamp, fix.accuracy <= 30,
              frame.reroute == true || (pendingReroute && frame.offRoute == true) else { return nil }
        pendingReroute = false
        cue = nil
        guard let motion = frame.departureFix else { return fix }
        return .init(point: fix.point, accuracy: fix.accuracy,
                     motion: ["heading":motion.heading, "speed":motion.speed, "accuracy":fix.accuracy, "confirmDeparture":1],
                     timestamp: fix.timestamp, speedMetersPerSecond: motion.speed)
    }
}
