import Combine
import CoreLocation
import CoreMotion
import Foundation

final class CurrentLocation: NSObject, ObservableObject, CLLocationManagerDelegate {
    struct Fix {
        let point: CustomRoute.Point
        let accuracy: Double
        let motion: [String: Double]?
        let timestamp: Date
        var speedMetersPerSecond: Double? = nil
        var courseAccuracy: Double? = nil
        var inferredCourse = false

        func isUsableForNavigation(at now: Date = .now, maximumAge: TimeInterval = 15) -> Bool {
            accuracy > 0 && accuracy <= 50 && abs(timestamp.timeIntervalSince(now)) <= maximumAge
        }

        var originText: String {
            point.routeInput
        }
    }

    @Published private(set) var latest: Fix?
    @Published private(set) var wantsTracking = false
    @Published private(set) var isLocating = false
    @Published private(set) var message: String?
    @Published private(set) var canOpenSettings = false
    @Published private(set) var authorization: CLAuthorizationStatus = .notDetermined
    @Published private(set) var hasPreciseLocation = false

    static let liveFixMaximumAge: TimeInterval = 5

    private let manager = CLLocationManager()
    let sensors = DirectionSensors()
    private var simulating = false
    private var foreground = true
    private var updating = false
    private var trackingForNavigation = false
    private var allowsNavigationInBackground = false

    var hasLocationAccess: Bool { authorization == .authorizedWhenInUse || authorization == .authorizedAlways }

    override init() {
        super.init()
        manager.delegate = self
        manager.distanceFilter = kCLDistanceFilterNone
        manager.headingFilter = kCLHeadingFilterNone
        manager.headingOrientation = .portrait
        manager.pausesLocationUpdatesAutomatically = false
        manager.activityType = .automotiveNavigation
        manager.showsBackgroundLocationIndicator = true
        refreshAuthorization()
    }

    func locate(forNavigation: Bool = false, continueInBackground: Bool = false) {
        trackingForNavigation = forNavigation
        allowsNavigationInBackground = forNavigation && continueInBackground
        manager.desiredAccuracy = forNavigation ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyBest
        wantsTracking = true
        isLocating = latest.map { $0.timestamp.timeIntervalSinceNow < -15 } ?? true
        message = nil
        canOpenSettings = false
        applyTrackingState(requestAccess: true)
    }

    func stop() {
        wantsTracking = false
        isLocating = false
        allowsNavigationInBackground = false
        applyTrackingState()
    }

    func requestLocationAccess() {
        guard foreground, authorization == .notDetermined else { return }
        manager.requestWhenInUseAuthorization()
    }

    func requestPreciseLocation() {
        guard foreground, hasLocationAccess, !hasPreciseLocation else { return }
        manager.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "DrivingNavigation")
    }

    func setForeground(_ enabled: Bool) {
        foreground = enabled
        if enabled { refreshAuthorization() }
        applyTrackingState()
    }

    func setSimulating(_ enabled: Bool) {
        simulating = enabled
        updateSensors()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        sensors.receive(newHeading)
    }

    private func updateSensors() {
        let active = updating && wantsTracking && foreground && hasLocationAccess && !simulating
        guard sensors.active != active else { return }
        sensors.setActive(active)
        if active && CLLocationManager.headingAvailable() {
            manager.startUpdatingHeading()
        } else {
            manager.stopUpdatingHeading()
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        refreshAuthorization()
        applyTrackingState()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard wantsTracking, foreground || allowsNavigationInBackground else { return }
        let now = Date()
        let maximumAge = trackingForNavigation ? Self.liveFixMaximumAge : 15
        let requiresNavigationAccuracy = trackingForNavigation
        let previousTimestamp = latest?.timestamp ?? .distantPast
        guard let location = locations.lazy.filter({
            $0.horizontalAccuracy > 0 &&
                (!requiresNavigationAccuracy || $0.horizontalAccuracy <= 50) &&
                abs($0.timestamp.timeIntervalSince(now)) <= maximumAge &&
                $0.timestamp > previousTimestamp
        }).max(by: { $0.timestamp < $1.timestamp }) else { return }
        do {
            let point = try MainActor.assumeIsolated { try RouteEngine.convertLocation(latitude: location.coordinate.latitude,
                                                       longitude: location.coordinate.longitude) }
            var motion: [String: Double]? = location.speed.isFinite && location.speed >= 1.39 &&
                (0..<360).contains(location.course) && (0...30).contains(location.courseAccuracy) &&
                location.horizontalAccuracy > 0 && location.horizontalAccuracy <= 30
                ? ["heading": location.course, "speed": location.speed, "accuracy": location.horizontalAccuracy]
                : nil
            let speed = location.speed.isFinite && location.speed >= 0 && location.speedAccuracy >= 0
                ? location.speed : nil
            let courseAccuracy = motion == nil ? nil : location.courseAccuracy
            if motion == nil, location.course < 0, let previous = latest, let speed,
               let inferred = MainActor.assumeIsolated({
                   LiveRouteNavigation.inferredHeading(previous: previous, point: point, accuracy: location.horizontalAccuracy,
                                                       speed: speed, timestamp: location.timestamp)
               }) {
                motion = ["heading": inferred, "speed": speed, "accuracy": location.horizontalAccuracy]
            }
            let fix = Fix(point: point, accuracy: location.horizontalAccuracy, motion: motion, timestamp: location.timestamp,
                          speedMetersPerSecond: speed, courseAccuracy: courseAccuracy,
                          inferredCourse: motion != nil && courseAccuracy == nil)
            #if DEBUG
            if trackingForNavigation {
                let previousSample = latest?.timestamp ?? location.timestamp
                NavigationVoice.trace.debug("Location fix=\(location.timestamp.timeIntervalSince1970) callback=\(now.timeIntervalSince1970) interval=\(location.timestamp.timeIntervalSince(previousSample)) accuracy=\(location.horizontalAccuracy)")
            }
            #endif
            latest = fix
            isLocating = false
            let approximate = manager.accuracyAuthorization == .reducedAccuracy
            message = approximate ? "已获取大致位置，可在设置中开启精确位置。" : nil
            canOpenSettings = approximate
        } catch {
            message = "无法转换当前位置。"
        }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard wantsTracking else { return }
        if (error as? CLError)?.code == .denied {
            fail("定位权限未开启。", settings: true)
        } else if (error as? CLError)?.code != .locationUnknown {
            message = "暂时无法更新位置。"
        }
    }

    private func applyTrackingState(requestAccess: Bool = false) {
        defer { updateSensors() }
        guard wantsTracking, foreground || (allowsNavigationInBackground && updating) else {
            stopUpdates()
            return
        }
        switch manager.authorizationStatus {
        case .notDetermined:
            if requestAccess { requestLocationAccess() }
        case .authorizedWhenInUse, .authorizedAlways:
            if manager.allowsBackgroundLocationUpdates != allowsNavigationInBackground {
                manager.allowsBackgroundLocationUpdates = allowsNavigationInBackground
            }
            if !updating {
                message = nil
                canOpenSettings = false
                isLocating = latest.map { $0.timestamp.timeIntervalSinceNow < -15 } ?? true
                updating = true
                manager.startUpdatingLocation()
            }
        case .denied:
            fail("定位权限未开启。", settings: true)
        case .restricted:
            fail("此设备限制了定位权限。")
        @unknown default:
            fail("暂时无法使用定位。")
        }
    }

    private func fail(_ text: String, settings: Bool = false) {
        stopUpdates()
        isLocating = false
        latest = nil
        message = text
        canOpenSettings = settings
    }

    private func stopUpdates() {
        if updating {
            manager.stopUpdatingLocation()
            updating = false
        }
        if manager.allowsBackgroundLocationUpdates { manager.allowsBackgroundLocationUpdates = false }
        updateSensors()
    }

    private func refreshAuthorization() {
        let wasPrecise = hasPreciseLocation
        authorization = manager.authorizationStatus
        hasPreciseLocation = hasLocationAccess && manager.accuracyAuthorization == .fullAccuracy
        if !hasLocationAccess || (wasPrecise && !hasPreciseLocation) { latest = nil }
    }
}

/// Separate observation keeps motion updates out of the GPS and navigation event streams.
final class DirectionSensors: ObservableObject {
    private let manager = CMMotionManager()
    private(set) var active = false
    @Published private(set) var phone: DirectionReading?
    private var latest: DirectionReading?
    private var timer: Timer?

    var supportsGyroscope: Bool { manager.isDeviceMotionAvailable && manager.isGyroAvailable }

    func setActive(_ enabled: Bool) {
        active = enabled
        timer?.invalidate()
        timer = nil
        latest = nil
        phone = nil
        guard enabled else {
            manager.stopDeviceMotionUpdates()
            return
        }
        if supportsGyroscope {
            manager.deviceMotionUpdateInterval = 0.1
            manager.startDeviceMotionUpdates(using: .xArbitraryZVertical)
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    func receive(_ sample: CLHeading) {
        guard active else { return }
        latest = .compass(trueNorth: sample.trueHeading, magnetic: sample.magneticHeading,
                          accuracy: sample.headingAccuracy, timestamp: sample.timestamp)
    }

    private func refresh() {
        guard let latest, abs(latest.timestamp.timeIntervalSinceNow) <= 5 else {
            if phone != nil { phone = nil }
            return
        }
        if let phone, phone.source == latest.source,
           abs((latest.degrees - phone.degrees).remainder(dividingBy: 360)) < 2,
           latest.timestamp.timeIntervalSince(phone.timestamp) < 1 { return }
        phone = latest
    }

    var motion: MotionReading? {
        guard active, let sample = manager.deviceMotion,
              abs(ProcessInfo.processInfo.systemUptime - sample.timestamp) < 1 else { return nil }
        let rate = sample.rotationRate, gravity = sample.gravity
        return MotionReading(radians: .init(rate.x, rate.y, rate.z), gravity: .init(gravity.x, gravity.y, gravity.z),
                             pitch: sample.attitude.pitch, roll: sample.attitude.roll)
    }

    deinit {
        timer?.invalidate()
        manager.stopDeviceMotionUpdates()
    }
}
