import Foundation

struct LiveRouteNavigation {
    enum State { case waiting, onRoute, offRoute, arrived }

    private(set) var state: State = .waiting
    private var progress: Double?
    private var lastMatchedAt: Date?
    private var lastFixAt: Date?
    private var misses = 0
    private var spokenTurn: Double?
    private var spokenNear = false

    var activeDistance: Double? {
        state == .onRoute || state == .arrived ? progress : nil
    }

    mutating func waitForFix() {
        guard state != .arrived else { return }
        state = .waiting
        misses = 0
    }

    mutating func update(_ fix: CurrentLocation.Fix, track: RouteTrack, route: RouteResult,
                         announceTurns: Bool = true, now: Date = Date()) -> String? {
        guard state != .arrived else { return nil }
        if let lastFixAt, fix.timestamp <= lastFixAt { return nil }
        guard fix.isUsableForNavigation(at: now) else {
            waitForFix()
            return nil
        }
        lastFixAt = fix.timestamp
        let elapsed = lastMatchedAt.map { fix.timestamp.timeIntervalSince($0) } ?? 0
        let allowed: ClosedRange<Double>
        if let progress, elapsed < 45 {
            // At crossings, avoid jumping to a distant part of the same route.
            let reachable = min(track.length, progress + max(45, elapsed * 45 + fix.accuracy * 2))
            allowed = max(0, progress - 30)...reachable
        } else {
            allowed = 0...track.length
        }
        let tolerance = min(50, max(25, fix.accuracy * 1.5))
        guard let matched = track.nearestDistance(to: fix.point, within: tolerance,
                                                  allowed: allowed, heading: fix.motion?["heading"]) else {
            misses += 1
            let newlyOffRoute = misses == 2
            state = misses >= 2 ? .offRoute : .waiting
            return newlyOffRoute ? "已偏离规划路线，请在方便时重新规划。" : nil
        }
        misses = 0
        state = .onRoute
        lastMatchedAt = fix.timestamp
        progress = elapsed < 45 ? max(progress ?? 0, matched) : matched

        if fix.accuracy <= 25, track.length - matched <= 22, let end = track.points.last {
            let scale = 111_195 * cos(end.latitude * .pi / 180)
            let gap = hypot((end.longitude - fix.point.longitude) * scale,
                            (end.latitude - fix.point.latitude) * 111_195)
            if gap <= 25 {
                progress = track.length
                state = .arrived
                return route.destinationGapNotice.map { "已到达路线终点。\($0)。" } ?? "已到达路线终点。"
            }
        }

        guard announceTurns, let progress, let turn = route.nextManeuver(after: progress),
              turn.distance - progress <= 160 else { return nil }
        let remaining = turn.distance - progress
        let near = remaining <= 45
        guard spokenTurn != turn.distance || (near && !spokenNear) else { return nil }
        spokenTurn = turn.distance
        spokenNear = near
        let road = turn.roadName.isEmpty ? "" : "，驶入\(turn.roadName)"
        return "前方\(Int(ceil(remaining)))米\(turn.direction)\(road)。"
    }
}
