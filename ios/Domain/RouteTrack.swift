import Foundation

struct RoutePose {
    let point: CustomRoute.Point
    let from: CustomRoute.Point
    let to: CustomRoute.Point

    var bearing: Double? {
        let east = (to.longitude - from.longitude) * cos(point.latitude * .pi / 180)
        let north = to.latitude - from.latitude
        return east == 0 && north == 0 ? nil : atan2(east, north)
    }

    static func live(_ fix: CurrentLocation.Fix) -> RoutePose {
        let point = fix.point
        guard let heading = fix.motion?["heading"] else {
            return .init(point: point, from: point, to: point)
        }
        let radians = heading * .pi / 180
        let ahead = CustomRoute.Point(latitude: point.latitude + cos(radians) / 10_000,
            longitude: point.longitude + sin(radians) / (10_000 * max(0.1, cos(point.latitude * .pi / 180))))
        return .init(point: point, from: point, to: ahead)
    }
}

struct RouteTrack {
    let points: [CustomRoute.Point]
    let distances: [Double]
    private let elapsedSeconds: [Double]?

    init(_ route: CustomRoute, segmentSeconds: [Double]? = nil) {
        points = route.coordinates
        var distances = [0.0]
        for (a, b) in zip(points, points.dropFirst()) {
            // Match the planner's replay distance, so turns and the marker agree.
            let longitudeScale = cos(b.latitude * .pi / 180)
            let segment = 111_195 * hypot((b.longitude - a.longitude) * longitudeScale, b.latitude - a.latitude)
            distances.append(distances.last! + segment)
        }
        self.distances = distances
        if let segmentSeconds, segmentSeconds.count == distances.count - 1,
           segmentSeconds.allSatisfy({ $0.isFinite && $0 >= 0 }) {
            var elapsed = [0.0]
            for seconds in segmentSeconds { elapsed.append(elapsed.last! + seconds) }
            elapsedSeconds = elapsed
        } else {
            elapsedSeconds = nil
        }
    }

    var length: Double { distances.last ?? 0 }

    func timeRemaining(at distance: Double) -> Double? {
        guard let elapsedSeconds, let total = elapsedSeconds.last else { return nil }
        guard distance < length else { return 0 }
        let end = segmentEnd(after: distance)
        guard end > 0 else { return total }
        let fraction = (distance - distances[end - 1]) / (distances[end] - distances[end - 1])
        let traveled = elapsedSeconds[end - 1] + fraction * (elapsedSeconds[end] - elapsedSeconds[end - 1])
        return max(0, total - traveled)
    }

    private func segmentEnd(after distance: Double) -> Int {
        var low = 0
        var high = distances.count
        while low < high {
            let middle = (low + high) / 2
            if distances[middle] <= distance { low = middle + 1 } else { high = middle }
        }
        return low
    }

    func nearestDistance(to point: CustomRoute.Point, within tolerance: Double,
                         allowed: ClosedRange<Double>, heading: Double?) -> Double? {
        var bestScore = Double.infinity
        var match: Double?
        let scale = 111_195 * cos(point.latitude * .pi / 180)
        let first = max(1, segmentEnd(after: allowed.lowerBound.nextDown))
        let end = min(points.count, segmentEnd(after: allowed.upperBound) + 1)
        guard first < end else { return nil }
        for index in first..<end {
            let a = points[index - 1], b = points[index]
            let x = (b.longitude - a.longitude) * scale
            let y = (b.latitude - a.latitude) * 111_195
            let squared = x * x + y * y
            guard squared > 0 else { continue }
            let east = (point.longitude - a.longitude) * scale
            let north = (point.latitude - a.latitude) * 111_195
            let t = min(1, max(0, (east * x + north * y) / squared))
            let gap = hypot(east - x * t, north - y * t)
            let progress = distances[index - 1] + t * (distances[index] - distances[index - 1])
            guard gap <= tolerance, allowed.contains(progress) else { continue }
            var score = gap
            if let heading {
                let bearing = atan2(x, y) * 180 / .pi
                let angle = abs((bearing - heading + 540).truncatingRemainder(dividingBy: 360) - 180)
                if angle > 105 { continue }
                score += angle * 0.2
            }
            if score < bestScore {
                bestScore = score
                match = progress
            }
        }
        return match
    }

    func pose(at distance: Double) -> RoutePose {
        let distance = min(max(0, distance), length)
        let next = segmentEnd(after: distance)
        let index = next < distances.count ? next : distances.lastIndex { $0 < length }.map { $0 + 1 } ?? 0
        guard index > 0 else {
            return RoutePose(point: points[0], from: points[0], to: points[0])
        }
        let previous = index - 1
        let fraction = (distance - distances[previous]) / (distances[index] - distances[previous])
        let a = points[previous], b = points[index]
        let point = CustomRoute.Point(latitude: a.latitude + (b.latitude - a.latitude) * fraction,
                                      longitude: a.longitude + (b.longitude - a.longitude) * fraction)
        return RoutePose(point: point, from: a, to: b)
    }

    func drivingPose(at distance: Double) -> RoutePose {
        let current = pose(at: distance)
        let from = pose(at: distance - 18).point
        let to = pose(at: distance + 18).point
        return from == to ? current : RoutePose(point: current.point, from: from, to: to)
    }

}
