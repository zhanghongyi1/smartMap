import Foundation

func verifyDirections() {
    let now = Date()
    let point = CustomRoute.Point(latitude: 40, longitude: 116)
    func compass(_ north: Double, _ magnetic: Double = 125, accuracy: Double = 5, age: Double = 0) -> DirectionReading? {
        .compass(trueNorth: north, magnetic: magnetic, accuracy: accuracy,
                 timestamp: now.addingTimeInterval(-age), now: now)
    }
    let stopped = CurrentLocation.Fix(point: point, accuracy: 5, motion: nil, timestamp: now, speedMetersPerSecond: 0)
    let phone = compass(359.8)!
    precondition(phone.label == "北 0°" && phone.source == .trueNorth)
    precondition(compass(-1, 90)?.source == .magnetic && compass(-1, 90)?.label == "东 90°")
    precondition(compass(-1, -1) == nil && compass(0, accuracy: -1) == nil && compass(0, accuracy: 31) == nil)
    precondition(compass(0, age: 6) == nil && compass(.nan, .infinity) == nil)
    for degrees in [0.0, 45, 90, 180, 270, 359, 1] {
        let heading = DirectionReading.forMarker(stopped, phone: compass(degrees), now: now)
        let pose = RoutePose.marker(at: point, heading: heading?.degrees)
        let error = (pose.bearing! * 180 / .pi - degrees).remainder(dividingBy: 360)
        precondition(abs(error) < 0.001 && stopped.motion == nil)
    }
    let driving = CurrentLocation.Fix(point: point, accuracy: 4, motion: ["speed":12,"heading":180],
                                      timestamp: now, speedMetersPerSecond: 12, courseAccuracy: 6)
    precondition(DirectionReading.forMarker(driving, phone: phone, now: now)?.label == "南 180°")
    precondition(DirectionReading.forMarker(driving, phone: phone, now: now.addingTimeInterval(8)) == nil)
    var unknown = stopped
    unknown.speedMetersPerSecond = 10
    precondition(DirectionReading.forMarker(unknown, phone: phone, now: now) == nil)
    let flat = MotionReading(radians: .init(0,0,-.pi/2), gravity: .init(0,0,-1), pitch: 0, roll: 0)!
    let mounted = MotionReading(radians: .init(0,-.pi/2,0), gravity: .init(0,-1,0), pitch: .pi/2, roll: 0)!
    precondition(abs(flat.turnRate - 90) < 0.001 && abs(mounted.turnRate - 90) < 0.001)
    precondition(abs(mounted.pitch - 90) < 0.001 && flat.rotation.z < 0)
    precondition(MotionReading(radians: .init(.nan,0,0), gravity: .zero, pitch: 0, roll: 0) == nil)
    print("Compass, stale fixes, travel priority, map angles and gyroscope projection passed.")
}
