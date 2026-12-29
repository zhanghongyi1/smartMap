import Foundation

/// Compass and travel headings are clockwise degrees. Only travel headings can enter routing.
struct DirectionReading {
    enum Source: String {
        case course = "GPS 航向", displacement = "位移推算", trueNorth = "手机 · 真北", magnetic = "手机 · 磁北"
    }

    let degrees: Double
    let source: Source
    let accuracy: Double?
    let timestamp: Date

    static func compass(trueNorth: Double, magnetic: Double, accuracy: Double,
                        timestamp: Date, now: Date = .now) -> DirectionReading? {
        guard (0...30).contains(accuracy), abs(now.timeIntervalSince(timestamp)) <= 5 else { return nil }
        let useTrue = (0..<360).contains(trueNorth)
        let degrees = useTrue ? trueNorth : magnetic
        guard (0..<360).contains(degrees) else { return nil }
        return .init(degrees: degrees, source: useTrue ? .trueNorth : .magnetic,
                     accuracy: accuracy, timestamp: timestamp)
    }

    static func travel(_ fix: CurrentLocation.Fix?, now: Date = .now) -> DirectionReading? {
        guard let fix, fix.isUsableForNavigation(at: now, maximumAge: CurrentLocation.liveFixMaximumAge),
              fix.accuracy <= 30, let heading = fix.motion?["heading"], (0..<360).contains(heading),
              let speed = fix.motion?["speed"], speed.isFinite, speed >= 1.39 else { return nil }
        return .init(degrees: heading, source: fix.inferredCourse ? .displacement : .course,
                     accuracy: fix.courseAccuracy, timestamp: fix.timestamp)
    }

    static func forMarker(_ fix: CurrentLocation.Fix, phone: @autoclosure () -> DirectionReading?,
                          now: Date = .now) -> DirectionReading? {
        if let course = travel(fix, now: now) { return course }
        // Never substitute the passenger's phone for an unreliable moving course.
        guard fix.isUsableForNavigation(at: now), (fix.speedMetersPerSecond ?? fix.motion?["speed"] ?? 0) < 1.39,
              let phone = phone(), abs(phone.timestamp.timeIntervalSince(now)) <= 5 else { return nil }
        return phone
    }

    var label: String {
        let names = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"]
        return "\(names[Int((degrees + 22.5) / 45) % 8]) \(Int(degrees.rounded()) % 360)°"
    }
}

struct MotionReading {
    let rotation: SIMD3<Double>
    let turnRate: Double
    let pitch: Double
    let roll: Double

    init?(radians: SIMD3<Double>, gravity: SIMD3<Double>, pitch: Double, roll: Double) {
        let factor = 180 / Double.pi
        let degrees = radians * factor
        // Project angular velocity onto the downward axis. Clockwise is positive even on a tilted mount.
        let clockwise = degrees.x * gravity.x + degrees.y * gravity.y + degrees.z * gravity.z
        guard clockwise.isFinite, pitch.isFinite, roll.isFinite else { return nil }
        self.rotation = degrees
        self.turnRate = clockwise
        self.pitch = pitch * factor
        self.roll = roll * factor
    }
}
