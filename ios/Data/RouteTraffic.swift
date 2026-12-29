import Foundation

struct RouteTraffic {
    enum Level: Int, CaseIterable {
        case smooth = 0, slow = 1, congested = 2, severe = 4

        var title: String {
            switch self {
            case .smooth: "畅通"
            case .slow: "缓行"
            case .congested: "拥堵"
            case .severe: "严重拥堵"
            }
        }

    }

    let source: [CustomRoute.Point]
    let path: [CustomRoute.Point]
    let levels: [Level?]
    let receivedAt: Date
    private let congestion: [Range<Double>]

    init(source: [CustomRoute.Point], path: [CustomRoute.Point], levels: [Level?], receivedAt: Date = .now) {
        self.source = source
        self.path = path
        self.levels = levels
        self.receivedAt = receivedAt
        // Use only continuous, direction-matched samples. Unknown sections must
        // split the run even when the same road is congested on both sides.
        var runs: [Range<Double>] = []
        let distances = RouteTrack.distances(along: path)
        if levels.count + 1 == distances.count {
            var start: Int?
            for i in 0...levels.count {
                if i < levels.count, levels[i] == .congested || levels[i] == .severe {
                    if start == nil { start = i }
                } else if let first = start {
                    if distances[i] - distances[first] >= 150 {
                        runs.append(distances[first]..<distances[i])
                    }
                    start = nil
                }
            }
        }
        congestion = runs
    }

    struct Alerts {
        private var announcedThrough = -Double.infinity
        private var lastAlert = Date.distantPast

        mutating func next(in traffic: RouteTraffic, progress: Double, until turn: Double?,
                           now: Date) -> String? {
            guard (0...180).contains(now.timeIntervalSince(traffic.receivedAt)),
                  now.timeIntervalSince(lastAlert) >= 60,
                  let run = traffic.congestion.first(where: {
                      $0.lowerBound > announcedThrough + 100 &&
                      (120...700).contains($0.lowerBound - progress) &&
                      $0.lowerBound < (turn ?? .infinity) - 30
                  }) else { return nil }
            announcedThrough = run.upperBound
            lastAlert = now
            let meters = Int(((run.lowerBound - progress) / 50).rounded()) * 50
            return "前方约\(meters)米，路段拥堵。"
        }
    }

    private struct Response: Decodable {
        struct Result: Decodable {
            let routes: [TrafficRoute]
        }
        let status: Int
        let result: Result?
    }

    private struct TrafficRoute: Decodable {
        struct Span: Decodable {
            let polyline_idx: [Int]?
            let level: Int?
        }
        struct Step: Decodable { let speed: [Span]? }
        let polyline: [Double]
        let steps: [Step]?
        let speed: [Span]?
    }

    static func load(track: RouteTrack, key: String) async throws -> RouteTraffic? {
        guard !key.isEmpty, let start = track.points.first, let end = track.points.last,
              start != end, track.length > 0 else { return nil }
        let spacing = max(350, track.length / 25)
        let waypoints = stride(from: spacing, to: track.length, by: spacing)
            .map { coordinate(track.pose(at: $0).point) }.joined(separator: ";")
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/direction/v1/driving/")!
        endpoint.queryItems = [.init(name: "from", value: coordinate(start)), .init(name: "to", value: coordinate(end)),
                               .init(name: "key", value: key), .init(name: "get_speed", value: "1")]
        if !waypoints.isEmpty { endpoint.queryItems?.append(.init(name: "waypoints", value: waypoints)) }
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: endpoint.url!, timeoutInterval: 9))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let decoded = try JSONDecoder().decode(Response.self, from: data)
        guard decoded.status == 0, let provider = decoded.result?.routes.first else { return nil }
        return match(track: track, provider: provider)
    }

    private static func coordinate(_ point: CustomRoute.Point) -> String {
        String(format: "%.6f,%.6f", locale: Locale(identifier: "en_US_POSIX"), point.latitude, point.longitude)
    }

    private struct Cell: Hashable { let x: Int; let y: Int }

    private struct Segment {
        let start: SIMD2<Double>
        let delta: SIMD2<Double>
        let length: Double
        let level: Level?

        init?(start: SIMD2<Double>, end: SIMD2<Double>, level: Level?) {
            let delta = end - start
            let length = hypot(delta.x, delta.y)
            guard length >= 0.5 else { return nil }
            self.start = start
            self.delta = delta
            self.length = length
            self.level = level
        }

        func distance(to point: SIMD2<Double>, heading: SIMD2<Double>) -> Double? {
            guard (delta.x * heading.x + delta.y * heading.y) / length >= 0.94 else { return nil }
            let offset = point - start
            let fraction = min(1, max(0, (offset.x * delta.x + offset.y * delta.y) / (length * length)))
            return hypot(offset.x - fraction * delta.x, offset.y - fraction * delta.y)
        }
    }

    private static func match(track: RouteTrack, provider: TrafficRoute) -> RouteTraffic? {
        guard let anchor = track.points.first else { return nil }

        let xScale = 111_195 * cos(anchor.latitude * .pi / 180)
        func project(_ point: CustomRoute.Point) -> SIMD2<Double> {
            .init((point.longitude - anchor.longitude) * xScale, (point.latitude - anchor.latitude) * 111_195)
        }
        func cell(_ point: SIMD2<Double>) -> Cell {
            .init(x: Int(floor(point.x / 70)), y: Int(floor(point.y / 70)))
        }

        guard provider.polyline.count >= 4, provider.polyline.count.isMultiple(of: 2) else { return nil }
        var latitude = provider.polyline[0], longitude = provider.polyline[1]
        var points: [SIMD2<Double>] = []
        for index in stride(from: 0, to: provider.polyline.count, by: 2) {
            if index > 0 {
                latitude += provider.polyline[index] / 1_000_000
                longitude += provider.polyline[index + 1] / 1_000_000
            }
            guard (-90...90).contains(latitude), (-180...180).contains(longitude) else { return nil }
            points.append(project(.init(latitude: latitude, longitude: longitude)))
        }
        var providerLevels = Array<Level?>(repeating: nil, count: points.count - 1)
        for span in (provider.speed ?? []) + (provider.steps ?? []).flatMap({ $0.speed ?? [] }) {
            guard let indices = span.polyline_idx, indices.count == 2, indices[0] >= 0,
                  let raw = span.level, let level = Level(rawValue: raw) else { continue }
            let start = indices[0] / 2, end = indices[1] / 2
            guard start < end, end < points.count else { continue }
            for index in start..<end { providerLevels[index] = level }
        }
        let providerSegments = providerLevels.enumerated().compactMap { index, level -> Segment? in
            guard let level else { return nil }
            return Segment(start: points[index], end: points[index + 1], level: level)
        }
        guard !providerSegments.isEmpty else { return nil }

        var grid: [Cell: [Segment]] = [:]
        let padding = SIMD2<Double>(repeating: 12)
        for segment in providerSegments {
            let start = segment.start
            let end = segment.start + segment.delta
            let lower = cell(.init(min(start.x, end.x), min(start.y, end.y)) - padding)
            let upper = cell(.init(max(start.x, end.x), max(start.y, end.y)) + padding)
            guard upper.x - lower.x <= 80, upper.y - lower.y <= 80 else { continue }
            for x in lower.x...upper.x {
                for y in lower.y...upper.y { grid[.init(x: x, y: y), default: []].append(segment) }
            }
        }
        func level(at point: SIMD2<Double>, heading: SIMD2<Double>) -> Level? {
            var nearest = 12.0
            var result: Level?
            for candidate in grid[cell(point)] ?? [] {
                guard let distance = candidate.distance(to: point, heading: heading), distance < nearest else { continue }
                nearest = distance
                result = candidate.level
            }
            return result
        }

        // Split long local edges for display while retaining every original route vertex.
        let step = max(25, track.length / 2_500)
        var path = [anchor]
        var levels: [Level?] = []
        for (start, end) in zip(track.points, track.points.dropFirst()) {
            let projectedStart = project(start), projectedEnd = project(end)
            let delta = projectedEnd - projectedStart
            let length = hypot(delta.x, delta.y)
            guard length > 0 else { continue }
            let heading = delta / length
            let divisions = max(1, Int(ceil(length / step)))
            for index in 0..<divisions {
                let fraction = Double(index + 1) / Double(divisions)
                let sample = projectedStart + delta * (Double(index) / Double(divisions))
                let first = level(at: sample + heading * (length / Double(divisions) * 0.25), heading: heading)
                let last = level(at: sample + heading * (length / Double(divisions) * 0.75), heading: heading)
                levels.append(first == last ? first : nil)
                path.append(index + 1 == divisions ? end : .init(
                    latitude: start.latitude + (end.latitude - start.latitude) * fraction,
                    longitude: start.longitude + (end.longitude - start.longitude) * fraction))
            }
        }
        guard levels.contains(where: { $0 != nil }) else { return nil }
        return .init(source: track.points, path: path, levels: levels)
    }
}
