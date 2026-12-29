import Foundation

struct RouteResult: Codable {
    struct GuidanceStep: Codable, Equatable {
        let distance: Double
        let kind, command, side, instruction, road, toward: String
        let exitNumber: String?
        let until: Double?
        let roundaboutExit: Int?

        var detail: String {
            [road, toward.isEmpty ? "" : toward + "方向"].filter { !$0.isEmpty }.joined(separator: " · ")
        }
    }

    struct Turn: Codable {
        let distance: Double
        let direction: String
        let roadName: String
        var medianEnd: Double? = nil
        var transitionEnd: Double? = nil
        var point: CustomRoute.Point? = nil
        var roadTransition: String? = nil
    }

    struct ReviewPoint: Codable, Equatable {
        let latitude: Double
        let longitude: Double
        let name: String?
        var id: String? = nil
        let matched: Bool
        var reviewReason: String? = nil
    }

    struct Junction: Codable {
        struct Branch: Codable {
            let direction: String
            let selected: Bool
        }

        struct Lane: Codable {
            let directions: [String]
            let selected: Bool
        }

        let distance: Double
        let branches: [Branch]
        struct Connection: Codable {
            let direction: String
            let roadName: String
        }

        let lanes: [Lane]?
        var laneCount: Int? = nil
        let fork: String?
        let connection: Connection?
        let name: String?
        var forkSide: String? = nil

        var selectedDirection: String? { branches.first(where: \.selected)?.direction }
        var guidanceDirection: String? { connection?.direction ?? fork }

        var isRelevant: Bool {
            guidanceDirection != nil || lanes != nil || branches.count >= 3 || selectedDirection.map { $0 != "直行" } == true
        }
    }

    /// Only marked junctions can recommend lanes. A count on the current
    /// road says nothing about turn permissions or the vehicle's position.
    struct LaneGuidance {
        let lanes: [Junction.Lane]
        let meters: Int?
        let recommended: [Int]
        let hasMarkings: Bool

        init?(currentLaneCount count: Int) {
            guard (1...10).contains(count) else { return nil }
            meters = nil
            hasMarkings = false
            recommended = []
            lanes = Array(repeating: .init(directions: [], selected: false), count: count)
        }

        init?(lanes: [Junction.Lane]?, remaining: Double?, laneCount: Int? = nil) {
            guard let remaining, remaining >= 5, let meters = Int(exactly: remaining.rounded(.up)) else { return nil }
            let lanes = lanes ?? []
            let count = laneCount ?? lanes.count
            guard (1...10).contains(count), lanes.isEmpty || lanes.count == count else { return nil }
            self.meters = meters
            hasMarkings = lanes.contains { !$0.directions.isEmpty }
            guard hasMarkings else {
                guard laneCount != nil else { return nil }
                self.lanes = Array(repeating: .init(directions: [], selected: false), count: count)
                recommended = []
                return
            }
            self.lanes = lanes
            recommended = lanes.indices.compactMap { index in
                let lane = lanes[index]
                guard lane.selected, lane.directions.contains(where: { !$0.isEmpty && $0 != "方向未知" })
                else { return nil }
                return index + 1
            }
        }

        var recommendation: String {
            if meters == nil { return "当前路段 · 同向 \(lanes.count) 条车道" }
            if !hasMarkings { return "同向 \(lanes.count) 条车道 · 转向未标注" }
            guard !recommended.isEmpty else { return "未标注推荐车道" }
            let numbers = recommended.map(String.init).joined(separator: "、")
            return "建议走左起第 \(numbers) 车道"
        }
    }

    struct RoadSection: Codable {
        let startIndex: Int
        let endIndex: Int
        let name: String?
        var laneCount: Int? = nil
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
    var guidanceSteps: [GuidanceStep]? = nil
    var trafficSignals: [Double]? = nil
    var segmentSeconds: [Double]? = nil
    var roadSections: [RoadSection]? = nil
    var originCoordinate: CustomRoute.Point? = nil
    var directedEdges: [String]? = nil
    var baseSegmentSeconds: [Double]? = nil
    var roadNames: [String]? = nil
    var roadLaneCounts: [Int?]? = nil
    var roadClasses: [String]? = nil
    var congestionSeconds: Double? = nil
    var networkRevision: String? = nil
    var alternatives: [RouteResult]? = nil

    var isVerifiedLocalRoute: Bool {
        route.source == .local && route.coordinates.count >= 2 && !needsReview && blockerCount == 0
    }

    var originGapNotice: String? {
        guard let gap = originGapMeters, gap.isFinite, gap >= 12 else { return nil }
        return "距所选位置直线约 \(Int(gap.rounded())) 米"
    }

    var destinationGapNotice: String? {
        guard let gap = destinationGapMeters, gap.isFinite, gap >= 80 else { return nil }
        return "驾车终点距目的地直线约 \(Int(gap.rounded())) 米"
    }

    func roadSection(at progress: Double, distances: [Double]) -> RoadSection? {
        roadSections?.first {
            distances.indices.contains($0.startIndex) && distances.indices.contains($0.endIndex)
                && distances[$0.startIndex] <= progress && progress < distances[$0.endIndex]
        }
    }

    func hasGeometricTurn(near distance: Double) -> Bool {
        turns.contains {
            ["左转", "右转", "掉头"].contains($0.direction) && abs($0.distance - distance) <= 22
        }
    }

    func nextManeuver(after progress: Double) -> Turn? {
        let step = guidanceSteps?.first { $0.distance > progress }
        let ordinary = nextOrdinaryManeuver(after: progress)
        if let step, step.distance <= (ordinary?.distance ?? .infinity) + 0.01 ||
            (step.kind == "circleExit" && insideRoundabout(progress)) {
            return Turn(distance: step.distance, direction: step.command, roadName: step.detail)
        }
        return ordinary
    }

    func insideRoundabout(_ distance: Double) -> Bool {
        guidanceSteps?.contains { step in
            guard let end = step.until else { return false }
            return distance >= step.distance && distance < end - 0.01
        } == true
    }

    private func nextOrdinaryManeuver(after progress: Double) -> Turn? {
        let turn = turns.first { candidate in
            candidate.distance > progress && candidate.direction != "直行" &&
                (candidate.roadTransition != nil || !(junctions?.contains {
                    $0.guidanceDirection.map { $0 != "分岔直行" } == true &&
                        abs($0.distance - candidate.distance) <= 22
                } ?? false))
        }
        for junction in junctions ?? [] where junction.distance > progress {
            if junction.distance >= (turn?.distance ?? .infinity) { break }
            if let direction = junction.guidanceDirection {
                if direction == "分岔直行", hasGeometricTurn(near: junction.distance) { continue }
                if let turn, turn.roadTransition != nil, turn.distance - junction.distance <= 22 { continue }
                return Turn(distance: junction.distance, direction: direction, roadName: junction.connection?.roadName ?? "")
            }
            guard let direction = junction.selectedDirection, direction != "直行",
                  !turns.contains(where: {
                      $0.direction == direction && abs($0.distance - junction.distance) <= 22
                  }) else { continue }
            return Turn(distance: junction.distance, direction: direction, roadName: "")
        }
        return turn
    }
}
