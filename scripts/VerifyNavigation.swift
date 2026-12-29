import Foundation
@main
struct Check {
    @MainActor static func main() async {
        do {
            verifyDirections()
            verifyLaneGuidance()
            verifyNavigationAlerts()
            await verifyPlaceSearch()
            let engine = RouteEngine()
            let places = try await LocalPlaceIndex.shared.search("龙跃苑四区")
            guard places.contains(where: { $0.title.contains("门") }) else { exit(7) }
            let comments = try RouteDataUpdates.parseComments(Data("""
            <p>2026-12-01 01:02:03</p><p>用户 2026-12-02 02:03:04</p><p>正文</p>文明发帖 和谐交流
            """.utf8))
            guard comments.first?.body == "正文" else { exit(8) }
            print("Local search and comment parser passed.")
            let data = try await engine.plan(origin:"龙跃苑四区",destination:"联想全球总部东区",geocoderKey:"")
            let route = try JSONDecoder().decode(RouteResult.self,from:data)
            print("Routes",route.alternatives?.count ?? 0,route.distanceMeters,route.turns.count)
            guard let choices = route.alternatives, choices.count == 4 else { exit(2) }
            let snapshot = try JSONEncoder().encode(route)
            let restored = try JSONDecoder().decode(RouteResult.self, from: snapshot)
            guard restored.alternatives?.count == 4, restored.directedEdges?.count == restored.route.coordinates.count - 1,
                  restored.roadLaneCounts?.count == restored.route.coordinates.count,
                  restored.guidanceSteps != nil, restored.alternatives?.map(\.guidanceSteps) == choices.map(\.guidanceSteps)
            else { exit(9) }
            for result in choices {
                var session = LiveRouteNavigation()
                var count = 0
                var reminders = 0
                var advance = false
                var urgent = false
                var guided = Set<Double>()
                for i in 0...2000 {
                    guard let frame = session.simulate(result, elapsedMS:Double(i)*1000,rate:1,voiceRate:1) else { print("Simulation error",i,session.failure ?? "nil");exit(3) }
                    precondition(frame.automaticSpeech(includeReminders: false) == frame.prompt)
                    if let reminder = frame.reminder {
                        precondition(frame.prompt == nil && frame.automaticSpeech(includeReminders: true) == reminder)
                        precondition(session.matchedReplay == frame.replay)
                        reminders += 1
                    }
                    if let at = frame.turnAt, let step = result.guidanceSteps?.first(where: { abs($0.distance - at) < 0.01 }) {
                        guard frame.maneuver?.instruction == step.instruction,
                              frame.maneuver?.direction == step.command else { exit(10) }
                        if frame.prompt?.contains(step.instruction) == true { guided.insert(step.distance) }
                    }
                    if frame.prompt != nil { count += 1 }
                    if session.mapWarning == .prepare { advance = true }
                    if session.mapWarning == .urgent { urgent = true }
                    if frame.arrived == true { break }
                }
                print("Simulation",session.state,count,"guided junctions",guided.count,"road reminders",reminders)
                precondition(reminders > 0)
                precondition(advance && urgent && session.mapWarning == nil)
                if result.guidanceSteps?.isEmpty == false && guided.isEmpty { exit(11) }
                guard session.state == .arrived, count > 1 else { exit(4) }
            }
            var live = LiveRouteNavigation()
            let track = RouteTrack(route.route)
            for i in 0...3 {
                let point = track.pose(at: Double(max(0,i-1))*10).point
                let fix = CurrentLocation.Fix(point:point,accuracy:3,motion:nil,timestamp:Date().addingTimeInterval(Double(i-3)),speedMetersPerSecond:i==0 ? 0:10)
                _ = live.update(fix,route:route,voiceRate:1)
                print("Live",live.state,live.cue?.text ?? "nil")
                if i < 2 && live.state != .waiting { exit(5) }
            }
            if live.state != .onRoute { exit(6) }
        } catch { print(error, error.localizedDescription); exit(1) }
    }
}

@MainActor
private func verifyLaneGuidance() {
    typealias Guide = RouteResult.LaneGuidance
    typealias Lane = RouteResult.Junction.Lane
    let lanes = [Lane(directions: ["左转"], selected: false),
                 Lane(directions: ["直行"], selected: false),
                 Lane(directions: ["直行"], selected: true),
                 Lane(directions: ["右转"], selected: false)]
    let one = Guide(lanes: lanes, remaining: 179.3)
    precondition(one?.recommendation == "建议走左起第 3 车道" && one?.meters == 180)
    var several = lanes
    several[1] = Lane(directions: ["左转", "直行"], selected: true)
    precondition(Guide(lanes: several, remaining: 50)?.recommended == [2, 3])
    precondition(Guide(lanes: [lanes[0], lanes[3]], remaining: 40)?.recommended == [])
    precondition(Guide(lanes: [.init(directions: ["方向未知"], selected: true)], remaining: 40)?.recommended == [])
    precondition(Guide(lanes: nil, remaining: 25) == nil)
    precondition(Guide(lanes: [], remaining: 25) == nil)
    let counted = Guide(lanes: [], remaining: 120, laneCount: 3)
    precondition(counted?.hasMarkings == false && counted?.lanes.count == 3 && counted?.recommended == [])
    precondition(Guide(lanes: nil, remaining: 90, laneCount: 0) == nil)
    precondition(Guide(lanes: nil, remaining: 90, laneCount: 11) == nil)
    precondition(Guide(lanes: lanes, remaining: 90, laneCount: 3) == nil)
    precondition(Guide(lanes: lanes, remaining: 4.9) == nil)
    precondition(Guide(lanes: lanes, remaining: .nan) == nil)

    func point(_ meters: Double) -> CustomRoute.Point {
        .init(latitude: 40 + meters / 111195, longitude: 116)
    }
    let path = CustomRoute(version: 1, coordinateSystem: "GCJ-02", source: .local,
                           originName: "起点", destinationName: "终点", coordinates: [point(0), point(300), point(600)])
    let junction = RouteResult.Junction(distance: 300, branches: [.init(direction: "直行", selected: true)],
                                        lanes: lanes, fork: nil, connection: nil, name: nil)
    var route = RouteResult(route: path, turns: [], distanceMeters: 600, durationSeconds: 50,
                            originGapMeters: 0, destinationGapMeters: 0, points: [], blockerCount: 0,
                            needsReview: false, junctions: [junction])
    route.roadSections = [.init(startIndex: 0, endIndex: 1, name: "测试路", laneCount: 2)]
    let track = RouteTrack(path)
    let start = LiveRouteNavigation.startMessage(for: route)
    precondition(start.contains("开始导航") && start.contains("600米") && start.contains("1分钟"))
    precondition(LiveRouteNavigation.startMessage(for: route, simulated: true).hasPrefix("开始模拟导航"))
    route.route.destinationName = "龙跃苑四区"
    precondition(LiveRouteNavigation.startMessage(for: route).contains("前往龙跃苑四区"))
    route.route.destinationName = "116.32, 40.05"
    precondition(!LiveRouteNavigation.startMessage(for: route).contains("116.32"))
    var busy = LiveRouteNavigation(confirmDeparture: false)
    let now = Date()
    func sample(_ meters: Double, _ age: Double) -> CurrentLocation.Fix {
        .init(point: point(meters), accuracy: 3, motion: nil, timestamp: now.addingTimeInterval(-age),
              speedMetersPerSecond: 10)
    }
    precondition(busy.update(sample(10,2), route: route, voiceRate: 1, speechBusy: true) == nil)
    let firstCue = busy.update(sample(20,1), route: route, voiceRate: 1)
    precondition(firstCue != nil && firstCue == busy.matchedReplay)
    precondition(busy.update(sample(30,0), route: route, voiceRate: 1) == nil)
    // A reroute may have been requested while the screen was locked. Only
    // consume it on a fresh, still-off-route fix when guidance resumes.
    var deferred = LiveRouteNavigation(confirmDeparture: false)
    func outside(_ age: Double) -> CurrentLocation.Fix {
        .init(point: .init(latitude: 40.001, longitude: 116.01), accuracy: 3, motion: nil,
              timestamp: now.addingTimeInterval(-age), speedMetersPerSecond: 10)
    }
    _ = deferred.update(sample(10,4.5), route: route, voiceRate: 1)
    _ = deferred.update(outside(4), route: route, voiceRate: 1)
    _ = deferred.update(outside(0.8), route: route, voiceRate: 1)
    precondition(deferred.state == .offRoute && deferred.cue?.reroute == true)
    precondition(deferred.mapWarning == .urgent)
    let resumedOffRoute = outside(0.2)
    _ = deferred.update(resumedOffRoute, route: route, voiceRate: 1)
    precondition(deferred.automaticReroute(resumedOffRoute) != nil)
    precondition(deferred.automaticReroute(resumedOffRoute) == nil)
    var simulation = LiveRouteNavigation()
    _ = simulation.simulate(route, elapsedMS: 0, rate: 1, voiceRate: 1)
    precondition(simulation.laneGuidance == nil)
    let current = simulation.displayedLanes(on: route, track: track)
    precondition(simulation.mapWarning == nil)
    precondition(current?.meters == nil && current?.lanes.count == 2 && current?.recommended.isEmpty == true)
    _ = simulation.simulate(route, elapsedMS: 10000, rate: 1, voiceRate: 1)
    precondition(simulation.laneGuidance?.recommended == [3])
    precondition(simulation.displayedLanes(on: route, track: track)?.recommended == [3])
    _ = simulation.simulate(route, elapsedMS: 30000, rate: 1, voiceRate: 1)
    precondition(simulation.laneGuidance == nil)
    precondition(simulation.displayedLanes(on: route, track: track) == nil)
    var live = LiveRouteNavigation(confirmDeparture: false)
    func drive(_ position: CustomRoute.Point, age: Double, accuracy: Double) {
        let fix = CurrentLocation.Fix(point: position, accuracy: accuracy, motion: ["heading": 0, "speed": 10],
                                      timestamp: Date().addingTimeInterval(-age), speedMetersPerSecond: 10)
        _ = live.update(fix, route: route, voiceRate: 1)
    }
    drive(point(100), age: 4, accuracy: 3)
    precondition(live.laneGuidance == nil && live.mapWarning == nil)
    drive(point(110), age: 2, accuracy: 45)
    precondition(live.laneGuidance == nil)
    precondition(live.displayedLanes(on: route, track: track) == nil)
    drive(point(120), age: 1, accuracy: 3)
    precondition(live.laneGuidance?.recommended == [3])
    precondition(live.matchedReplay != nil)
    precondition(live.waitForFix() && !live.waitForFix())
    precondition(live.matchedReplay == nil && live.mapWarning == nil)
    let resumed = CurrentLocation.Fix(point: point(126), accuracy: 3, motion: nil,
                                      timestamp: Date().addingTimeInterval(-0.5), speedMetersPerSecond: 10)
    let recovery = live.update(resumed, route: route, voiceRate: 1)
    precondition(recovery != nil && recovery == live.matchedReplay)
    precondition(live.update(resumed, route: route, voiceRate: 1) == nil)
    drive(.init(latitude: 40.001, longitude: 116.01), age: 0, accuracy: 3)
    precondition(live.laneGuidance == nil)
    live.waitForFix()
    precondition(live.laneGuidance == nil)
    for marked in [true, false] {
        let right = RouteResult.Junction(distance: 300, branches: [.init(direction: "右转", selected: true)],
            lanes: marked ? [lanes[1], .init(directions: ["右转"], selected: true)] : nil,
            laneCount: 2, fork: nil, connection: nil, name: nil)
        let turning = RouteResult(route: path, turns: [.init(distance: 300, direction: "右转", roadName: "测试路")],
            distanceMeters: 600, durationSeconds: 50, originGapMeters: 0, destinationGapMeters: 0,
            points: [], blockerCount: 0, needsReview: false, junctions: [right])
        for simulated in [true, false] {
            var session = LiveRouteNavigation(confirmDeparture: false)
            let fix = CurrentLocation.Fix(point: point(80), accuracy: 3, motion: ["heading": 0, "speed": 10],
                timestamp: Date(), speedMetersPerSecond: 10)
            let spoken = simulated
                ? session.simulate(turning, elapsedMS: 5760, rate: 1, voiceRate: 1)?.prompt
                : session.update(fix, route: turning, voiceRate: 1)
            guard let guide = session.laneGuidance, let alert = session.laneAlert, let spoken else {
                preconditionFailure("Missing lane guidance or speech")
            }
            precondition(guide.lanes.count == 2 && guide.hasMarkings == marked)
            precondition(guide.recommended == (marked ? [2] : []))
            precondition(spoken.contains(alert) && alert.contains("请提前安全变道"))
            precondition(session.cue?.automaticSpeech(includeReminders: false) == spoken)
            precondition(spoken.contains("左起第2车道") == marked && session.cue?.replay == spoken)
            precondition(session.mapWarning == .prepare)
            precondition(session.prefersSymbols(in: .guidance))
            precondition(!session.prefersSymbols(in: .alerts) && !session.prefersSymbols(in: .muted))
            if simulated {
                _ = session.simulate(turning, elapsedMS: 19500, rate: 1, voiceRate: 1)
            } else {
                // A fresh match close to the turn can skip the advance window entirely.
                session = LiveRouteNavigation(confirmDeparture: false)
                let close = CurrentLocation.Fix(point: point(270), accuracy: 3,
                    motion: ["heading": 0, "speed": 10], timestamp: Date(), speedMetersPerSecond: 10)
                _ = session.update(close, route: turning, voiceRate: 1)
            }
            precondition(session.mapWarning == .urgent, "Missing close turn warning, simulated \(simulated)")
            session.waitForFix()
            precondition(session.mapWarning == nil && !session.prefersSymbols(in: .guidance))
        }
    }
    print("Lane guidance selection, distance, simulation, live match and loss of position passed.")
    print("Map edges, advance and immediate turns, off-route, voice and text fallbacks passed.")
}

private func verifyNavigationAlerts() {
    precondition(NavigationSoundMode.guidance.allows(alert: false) && NavigationSoundMode.guidance.allows(alert: true))
    precondition(!NavigationSoundMode.alerts.allows(alert: false) && NavigationSoundMode.alerts.allows(alert: true))
    precondition(!NavigationSoundMode.muted.allows(alert: false) && !NavigationSoundMode.muted.allows(alert: true))
    let now = Date()
    let path = (0...15).map { CustomRoute.Point(latitude: 40 + Double($0)*100/111195, longitude: 116) }
    let traffic = RouteTraffic(source: path, path: path, levels: [
        .smooth, .slow, .congested, nil, .severe, .congested, .smooth, .smooth,
        .slow, .smooth, .congested, .congested, .congested, .slow, .smooth
    ], receivedAt: now)
    var session = RouteTraffic.Alerts()
    precondition(session.next(in: traffic, progress: 0, until: 370, now: now) == nil)
    precondition(session.next(in: traffic, progress: 0, until: nil, now: now)?.contains("400米") == true)
    precondition(session.next(in: traffic, progress: 50, until: nil, now: now.addingTimeInterval(70)) == nil)
    precondition(session.next(in: traffic, progress: 600, until: nil, now: now.addingTimeInterval(181)) == nil)
    precondition(session.next(in: traffic, progress: 600, until: nil, now: now.addingTimeInterval(100)) != nil)
    print("Navigation voice modes, route-matched congestion, gaps, expiry and deduplication passed.")
}
