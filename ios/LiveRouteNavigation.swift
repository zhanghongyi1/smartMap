import Foundation

struct LiveRouteNavigation {
    enum State { case waiting, onRoute, offRoute, arrived }

    private(set) var state: State = .waiting
    private var progress: Double?
    private var lastMatchedAt: Date?
    private var lastFixAt: Date?
    private var unmatchedSince: Date?
    private var requestedReroute = false
    private var guidance = ManeuverSpeech()
    private(set) var announcesDeparture: Bool

    init(announcesDeparture: Bool = true) {
        self.announcesDeparture = announcesDeparture
    }

    mutating func takeAutomaticReroute(for fix: CurrentLocation.Fix) -> Bool {
        guard state == .offRoute, lastMatchedAt != nil, !requestedReroute,
              fix.accuracy <= 30, lastFixAt == fix.timestamp else { return false }
        requestedReroute = true
        return true
    }

    var activeDistance: Double? {
        state == .onRoute || state == .arrived ? progress : nil
    }

    mutating func waitForFix() {
        guard state != .arrived else { return }
        state = .waiting
        unmatchedSince = nil
    }

    mutating func update(_ fix: CurrentLocation.Fix, track: RouteTrack, route: RouteResult,
                         announceTurns: Bool = true, now: Date = Date()) -> String? {
        guard state != .arrived else { return nil }
        if let lastFixAt, fix.timestamp <= lastFixAt { return nil }
        guard fix.isUsableForNavigation(at: now, maximumAge: CurrentLocation.liveFixMaximumAge) else {
            waitForFix()
            return nil
        }
        lastFixAt = fix.timestamp
        let elapsed = lastMatchedAt.map { fix.timestamp.timeIntervalSince($0) } ?? 0
        let allowed: ClosedRange<Double>
        if let progress, progress.isFinite, elapsed < 45 {
            // At crossings, avoid jumping to a distant part of the same route.
            let anchor = min(track.length, max(0, progress))
            let reachable = min(track.length, anchor + max(45, elapsed * 45 + fix.accuracy * 2))
            allowed = max(0, anchor - 30)...reachable
        } else {
            allowed = 0...track.length
        }
        let tolerance = min(45, max(12, fix.accuracy * 1.5))
        guard let matched = track.nearestDistance(to: fix.point, within: tolerance,
                                                  allowed: allowed, heading: fix.motion?["heading"]) else {
            if let unmatchedSince {
                if fix.timestamp.timeIntervalSince(unmatchedSince) >= 3, state != .offRoute {
                    state = .offRoute
                    return "已偏离规划路线。"
                }
            } else {
                unmatchedSince = fix.timestamp
            }
            return nil
        }
        let recentTravel: Double
        if state == .onRoute, let progress, (0.5...6).contains(elapsed) {
            recentTravel = min(45, max(0, matched - progress))
        } else {
            recentTravel = 0
        }
        unmatchedSince = nil
        requestedReroute = false
        state = .onRoute
        lastMatchedAt = fix.timestamp
        progress = elapsed < 45 ? max(progress ?? 0, matched) : matched

        let prompt = navigationPrompt(route: route, progress: progress ?? matched, fix: fix,
                                      estimatedSpeed: recentTravel > 0 ? recentTravel / elapsed : 0,
                                      fixAge: max(0, now.timeIntervalSince(fix.timestamp)), enabled: announceTurns)

        if fix.accuracy <= 20, track.length - matched <= 12, let end = track.points.last {
            let scale = 111_195 * cos(end.latitude * .pi / 180)
            let gap = hypot((end.longitude - fix.point.longitude) * scale,
                            (end.latitude - fix.point.latitude) * 111_195)
            if gap <= min(15, max(8, fix.accuracy * 1.25)) {
                progress = track.length
                state = .arrived
                return ManeuverSpeech.arrival(for: route)
            }
        }

        return prompt
    }

    private mutating func navigationPrompt(route: RouteResult, progress: Double, fix: CurrentLocation.Fix,
                                           estimatedSpeed: Double, fixAge: TimeInterval, enabled: Bool) -> String? {
        guard enabled else { return nil }
        let starting = announcesDeparture
        announcesDeparture = false
        let cue = guidance.prompt(on: route, progress: progress, speed: fix.speedMetersPerSecond ?? estimatedSpeed,
                                  fixAge: fixAge, horizontalAccuracy: fix.accuracy)
        return cue ?? (starting ? "开始导航。" : nil)
    }
}

struct ManeuverSpeech {
    private struct Cue {
        let distance: Double
        let direction: String

        var requiresLanePreparation: Bool {
            direction.contains("匝道") || direction.contains("汇入") ||
                direction.contains("分岔") && direction != "分岔直行" ||
                direction == "掉头" || direction == "调头"
        }

        func leadDistance(at speed: Double) -> Double {
            requiresLanePreparation
                ? max(120, speed * 12)
                : max(80, speed * 9)
        }
    }

    private var cues: [Cue]?
    private var nextIndex = 0
    private var announcedPreview = false
    private var executionStartsAfter: Double = 0

    mutating func prompt(on route: RouteResult, progress: Double, speed: Double,
                         fixAge: TimeInterval = 0, horizontalAccuracy: Double = 0) -> String? {
        guard progress.isFinite else { return nil }
        if cues == nil { cues = Self.cues(for: route) }
        guard let cues else { return nil }

        while nextIndex < cues.count, cues[nextIndex].distance < progress {
            nextIndex += 1
            announcedPreview = false
        }
        guard cues.indices.contains(nextIndex) else { return nil }

        let cue = cues[nextIndex]
        let motion = speed.isFinite ? max(0, speed) : 0
        let remaining = cue.distance - progress
        let estimatedRemaining = remaining - motion * fixAge
        let action = Self.instruction(cue.direction)
        let executionDistance = min(65, max(12, motion * 3))
        let following = cues.indices.contains(nextIndex + 1) ? cues[nextIndex + 1] : nil
        let gap = following.map { $0.distance - cue.distance } ?? .infinity
        let closeSpacing = min(65, max(25, motion * 3))

        if progress >= executionStartsAfter, estimatedRemaining <= executionDistance {
            nextIndex += 1
            executionStartsAfter = cue.distance
            announcedPreview = false
            if let following, gap <= closeSpacing {
                // The driver hears both actions now. Keep the next turn's execution cue.
                announcedPreview = true
                let nextAction = Self.instruction(following.direction)
                return gap < 12 ? "现在\(action)，接着\(nextAction)。"
                    : "现在\(action)，再走\(Self.roundedMeters(gap))米，\(nextAction)。"
            }
            return "现在\(action)。"
        }

        let accuracyBuffer = min(25, max(0, horizontalAccuracy))
        guard !announcedPreview, estimatedRemaining <= cue.leadDistance(at: motion) + accuracyBuffer else {
            return nil
        }
        announcedPreview = true
        return "前方\(Self.roundedMeters(estimatedRemaining))米，\(action)。"
    }

    private static func cues(for route: RouteResult) -> [Cue] {
        let turns = route.turns.filter {
            $0.distance.isFinite && $0.distance >= 0 && isActionable($0.direction)
        }
        var mergedTurns: Set<Int> = []
        var cues: [Cue] = []
        for junction in route.junctions ?? [] where junction.distance.isFinite && junction.distance >= 0 {
            guard let direction = junction.guidanceDirection ?? junction.selectedDirection else { continue }
            if direction == "分岔直行", route.hasGeometricTurn(near: junction.distance) { continue }
            let spokenDirection: String
            if junction.connection == nil {
                switch junction.forkSide {
                case "left": spokenDirection = "走左侧分岔"
                case "right": spokenDirection = "走右侧分岔"
                case "middle": spokenDirection = "走中间分岔"
                default: spokenDirection = direction
                }
            } else {
                spokenDirection = direction
            }
            guard isActionable(spokenDirection) else { continue }
            let nearest = turns.indices.filter { index in
                let turn = turns[index]
                return !mergedTurns.contains(index) && abs(turn.distance - junction.distance) <= 12 &&
                    (turn.direction == direction || turn.direction == junction.selectedDirection ||
                     (junction.connection != nil && turn.roadTransition != nil))
            }.min { abs(turns[$0].distance - junction.distance) < abs(turns[$1].distance - junction.distance) }
            if let nearest { mergedTurns.insert(nearest) }
            cues.append(.init(distance: junction.distance, direction: spokenDirection))
        }
        for (index, turn) in turns.enumerated() where !mergedTurns.contains(index) {
            cues.append(.init(distance: turn.distance, direction: turn.direction))
        }
        return cues.sorted { $0.distance < $1.distance }
    }

    static func currentRoadPrompt(_ road: String) -> String {
        "当前沿\(road)行驶。"
    }

    static func arrival(for route: RouteResult) -> String {
        route.destinationGapNotice == nil ? "已到达终点。" : "已到达驾车终点，请确认目的地。"
    }

    private static func isActionable(_ direction: String) -> Bool {
        !direction.isEmpty && direction != "直行" && direction != "分岔直行" && direction != "按路线通过岔口"
    }

    private static func instruction(_ direction: String) -> String {
        switch direction {
        case "调头": return "掉头"
        default: return direction
        }
    }

    private static func roundedMeters(_ distance: Double) -> Int {
        Int((distance / 10).rounded()) * 10
    }
}
