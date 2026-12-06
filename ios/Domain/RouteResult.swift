import Foundation

struct RouteResult: Codable {
    struct Turn: Codable {
        let distance: Double
        let direction: String
        let roadName: String
        var roadTransition: String? = nil
    }

    struct ReviewPoint: Codable, Equatable {
        let latitude: Double
        let longitude: Double
        let name: String?
        let matched: Bool
        var reviewReason: String? = nil
        var sourceCategory: String? = nil
        var updatedAt: Date? = nil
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

    struct RoadSection: Codable {
        let startIndex: Int
        let endIndex: Int
        let name: String?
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

    var isVerifiedLocalRoute: Bool {
        route.source == .local && route.coordinates.count >= 2 && !needsReview && blockerCount == 0
    }

    var originGapNotice: String? {
        guard let gap = originGapMeters, gap.isFinite, gap >= 80 else { return nil }
        return "起点距可接入道路直线约 \(Int(gap.rounded())) 米"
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

extension RouteResult.ReviewPoint {
    private static let cameraDateFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter
    }()

    static func cameraDate(from text: String) -> Date? {
        cameraDateFormatter.date(from: text)
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        latitude = try values.decode(Double.self, forKey: .latitude)
        longitude = try values.decode(Double.self, forKey: .longitude)
        name = try values.decodeIfPresent(String.self, forKey: .name)
        matched = try values.decode(Bool.self, forKey: .matched)
        reviewReason = try values.decodeIfPresent(String.self, forKey: .reviewReason)
        sourceCategory = try values.decodeIfPresent(String.self, forKey: .sourceCategory)
        if let text = try? values.decode(String.self, forKey: .updatedAt) {
            updatedAt = Self.cameraDate(from: text)
        } else {
            updatedAt = try values.decodeIfPresent(Date.self, forKey: .updatedAt)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case latitude, longitude, name, matched, reviewReason, sourceCategory, updatedAt
    }
}
