import Foundation
import Combine

enum RouteDataUpdates {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    struct Bounds: Encodable {
        let west: Double
        let south: Double
        let east: Double
        let north: Double

        init(from: CustomRoute.Point, to: CustomRoute.Point) throws {
            // Allow for GCJ-02 displacement and nearby detours around the corridor.
            let margin = 0.018
            west = min(from.longitude, to.longitude) - margin
            south = min(from.latitude, to.latitude) - margin
            east = max(from.longitude, to.longitude) + margin
            north = max(from.latitude, to.latitude) + margin
            guard east - west <= 0.18, north - south <= 0.18,
                  west >= -180, east <= 180, south >= -85, north <= 85 else {
                throw Failure(message: "路网更新范围过大。请缩小起终点之间的范围。")
            }
        }
    }

    private struct CameraResponse: Decodable {
        let code: Int
        let data: [String]
    }

    private struct Camera: Encodable {
        let id: String
        let name: String
        let tags: String?
        let sourceCategory: String
        let longitude: Double
        let latitude: Double
        let updatedAt: String
    }

    private struct CameraSnapshot: Encodable {
        let coordinateSystem = "GCJ-02"
        let cameras: [Camera]
    }

    static let camerasFile = "cardududu-cameras.json"
    static let roadsFile = "downloaded-road-network.json"

    private static let roadEndpoints = [
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
        "https://overpass.nextgis.com/api/interpreter"
    ]

    static func cachedData(_ file: String) -> Data? {
        guard let url = try? cacheURL(file) else { return nil }
        return try? Data(contentsOf: url)
    }

    static func refreshCameras() async throws -> Int {
        let url = URL(string: "https://api.cardududu.com/v3/maps")!
        let data = try await download(URLRequest(url: url, timeoutInterval: 25), limit: 8_000_000)
        let snapshot = try decodeCameras(data)
        try save(snapshot.data, as: camerasFile)
        return snapshot.count
    }

    static func decodeCameras(_ data: Data) throws -> (data: Data, count: Int) {
        let response = try JSONDecoder().decode(CameraResponse.self, from: data)
        guard response.code == 200 else { throw Failure(message: "点位服务返回异常。") }
        var seen = Set<String>()
        let cameras: [Camera] = try response.data.compactMap { row in
            let fields = row.split(separator: "^", omittingEmptySubsequences: false)
            guard fields.count == 9, !fields[0].isEmpty,
                  let x = Double(fields[4]), let y = Double(fields[5]), x.isFinite, y.isFinite else {
                throw Failure(message: "点位接口格式发生变化。")
            }
            let longitude = 116 + x / 1_000_000
            let latitude = 40 + y / 1_000_000
            // The Beijing feed uses coordinates around (1, 0) for missing positions.
            guard (115...118).contains(longitude), (39...42).contains(latitude),
                  seen.insert(String(fields[0])).inserted else { return nil }
            return Camera(id: String(fields[0]), name: String(fields[1]), tags: fields[2].isEmpty ? nil : String(fields[2]),
                          sourceCategory: String(fields[3]), longitude: longitude,
                          latitude: latitude, updatedAt: String(fields[6]))
        }
        guard !cameras.isEmpty else { throw Failure(message: "接口未返回有效的北京点位。") }
        return (try JSONEncoder().encode(CameraSnapshot(cameras: cameras)), cameras.count)
    }

    static func refreshRoads(from: CustomRoute.Point, to: CustomRoute.Point) async throws -> Int {
        let bounds = try Bounds(from: from, to: to)
        let bbox = [bounds.south, bounds.west, bounds.north, bounds.east]
            .map { String(format: "%.6f", locale: Locale(identifier: "en_US_POSIX"), $0) }.joined(separator: ",")
        let query = """
        [out:json][timeout:40];
        way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"](\(bbox))->.roads;
        rel(bw.roads)["type"~"^restriction"]->.restrictions;
        (.roads; .restrictions;);
        (._; >>;);
        out body qt;
        """
        var errors: [String] = []
        for endpoint in roadEndpoints {
            try Task.checkCancellation()
            var url = URLComponents(string: endpoint)!
            url.queryItems = [URLQueryItem(name: "data", value: query)]
            var request = URLRequest(url: url.url!, timeoutInterval: 55)
            request.setValue("SmartMap-iOS", forHTTPHeaderField: "User-Agent")
            let network: (data: Data, count: Int)
            do {
                let data = try await download(request, limit: 30_000_000)
                network = try decodeRoads(data, bounds: bounds)
            } catch {
                try Task.checkCancellation()
                errors.append("\(url.host!)：\(error.localizedDescription)")
                continue
            }
            try save(network.data, as: roadsFile)
            return network.count
        }
        throw Failure(message: errors.joined(separator: "\n"))
    }

    static func decodeRoads(_ data: Data, bounds: Bounds) throws -> (data: Data, count: Int) {
        guard let response = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              response["remark"] == nil, let elements = response["elements"] as? [[String: Any]] else {
            throw Failure(message: "路网服务未返回完整数据。")
        }
        let nodes = Set(elements.compactMap { item -> Int64? in
            guard item["type"] as? String == "node", let latitude = item["lat"] as? Double,
                  let longitude = item["lon"] as? Double, abs(latitude) <= 90, abs(longitude) <= 180 else { return nil }
            return item["id"] as? Int64
        })
        let ways = elements.filter { $0["type"] as? String == "way" && ($0["tags"] as? [String: Any])?["highway"] is String }
        guard !nodes.isEmpty, !ways.isEmpty, ways.allSatisfy({ way in
            guard let references = way["nodes"] as? [Int64], references.count >= 2 else { return false }
            return references.allSatisfy(nodes.contains)
        }) else { throw Failure(message: "路网缺少道路或节点，已保留旧数据。") }
        let payload: [String: Any] = ["bounds": [bounds.west, bounds.south, bounds.east, bounds.north], "elements": elements]
        return (try JSONSerialization.data(withJSONObject: payload), ways.count)
    }

    private static func download(_ request: URLRequest, limit: Int) async throws -> Data {
        let (file, response): (URL, URLResponse)
        do {
            (file, response) = try await URLSession.shared.download(for: request)
        } catch let error as URLError {
            switch error.code {
            case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
                 .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
                throw Failure(message: "HTTPS 安全连接失败（\(error.errorCode)）。")
            case .timedOut:
                throw Failure(message: "连接数据服务超时。")
            default:
                throw error
            }
        }
        defer { try? FileManager.default.removeItem(at: file) }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw Failure(message: "数据服务暂不可用（HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)）。")
        }
        let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size > 0, size <= limit else { throw Failure(message: "数据下载大小异常。") }
        return try Data(contentsOf: file)
    }

    private static func cacheURL(_ file: String) throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: false)
            .appendingPathComponent("RouteUpdates", isDirectory: true).appendingPathComponent(file)
    }

    private static func save(_ data: Data, as file: String) throws {
        try Task.checkCancellation()
        let destination = try cacheURL(file)
        var folder = destination.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try folder.setResourceValues(resources)
        try data.write(to: destination, options: .atomic)
    }
}

@MainActor
final class RestrictionPointStore: ObservableObject {
    static let shared = RestrictionPointStore()
    @Published private(set) var points: [RouteResult.ReviewPoint] = []
    private var loaded = false

    func load(force: Bool = false) {
        guard force || !loaded else { return }
        struct Snapshot: Decodable {
            struct Camera: Decodable {
                let latitude: Double
                let longitude: Double
                let name: String?
                let sourceCategory: String?
                let updatedAt: String?
            }
            let coordinateSystem: String
            let cameras: [Camera]
        }
        let bundled = Bundle.main.url(forResource: "cardududu-cameras", withExtension: "json")
            .flatMap { try? Data(contentsOf: $0) }
        for data in [RouteDataUpdates.cachedData(RouteDataUpdates.camerasFile), bundled].compactMap({ $0 }) {
            guard let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data),
                  snapshot.coordinateSystem == "GCJ-02", !snapshot.cameras.isEmpty,
                  snapshot.cameras.allSatisfy({ (-90...90).contains($0.latitude) && (-180...180).contains($0.longitude) }) else { continue }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
            formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
            points = snapshot.cameras.map {
                .init(latitude: $0.latitude, longitude: $0.longitude, name: $0.name, matched: false,
                      sourceCategory: $0.sourceCategory, updatedAt: $0.updatedAt.flatMap { formatter.date(from: $0) })
            }
            loaded = true
            return
        }
    }
}

// Display and monitoring only; never participates in route selection.
struct RoadFenceGeometry {
    let areas: [[CustomRoute.Point]]
    let edges: [[CustomRoute.Point]]

    init(bounds: [[Double]], convert: (Double, Double) -> CustomRoute.Point) {
        var boxes: [[Double]] = []
        for box in bounds {
            guard box.count == 4, box.allSatisfy({ $0.isFinite }), box[0] < box[2], box[1] < box[3] else { continue }
            let rounded: [Double] = box.map { ($0 * 1e7).rounded() / 1e7 }
            boxes.append(rounded)
        }
        let xs = Array(Set(boxes.flatMap { [$0[0], $0[2]] })).sorted()
        let ys = Array(Set(boxes.flatMap { [$0[1], $0[3]] })).sorted()
        var occupied = Set<String>()
        func key(_ x: Int, _ y: Int) -> String { "\(x):\(y)" }
        if xs.count > 1 && ys.count > 1 {
            for x in 0..<xs.count - 1 { for y in 0..<ys.count - 1 {
                let mx = (xs[x] + xs[x + 1]) / 2, my = (ys[y] + ys[y + 1]) / 2
                if boxes.contains(where: { mx > $0[0] && mx < $0[2] && my > $0[1] && my < $0[3] }) {
                    occupied.insert(key(x, y))
                }
            } }
        }
        areas = boxes.map { b in [convert(b[0], b[1]), convert(b[2], b[1]), convert(b[2], b[3]), convert(b[0], b[3])] }
        var lines: [[CustomRoute.Point]] = []
        if xs.count > 1 && ys.count > 1 {
            for x in 0..<xs.count - 1 { for y in 0..<ys.count - 1 where occupied.contains(key(x, y)) {
                let a = convert(xs[x], ys[y]), b = convert(xs[x + 1], ys[y])
                let c = convert(xs[x + 1], ys[y + 1]), d = convert(xs[x], ys[y + 1])
                if !occupied.contains(key(x, y - 1)) { lines.append([a, b]) }
                if !occupied.contains(key(x + 1, y)) { lines.append([b, c]) }
                if !occupied.contains(key(x, y + 1)) { lines.append([c, d]) }
                if !occupied.contains(key(x - 1, y)) { lines.append([d, a]) }
            } }
        }
        edges = lines
    }

    // A 50m uncertainty band suppresses GPS jitter at the boundary.
    func contains(_ point: CustomRoute.Point) -> Bool? {
        let scale = 111195 * cos(point.latitude * .pi / 180)
        for edge in edges {
            let a = edge[0], b = edge[1]
            let ax = (a.longitude - point.longitude) * scale, ay = (a.latitude - point.latitude) * 111195
            let dx = (b.longitude - a.longitude) * scale, dy = (b.latitude - a.latitude) * 111195
            let t = max(0, min(1, -(ax * dx + ay * dy) / max(1e-12, dx * dx + dy * dy)))
            if hypot(ax + t * dx, ay + t * dy) <= 50 { return nil }
        }
        return areas.contains { polygon in
            var inside = false
            for i in polygon.indices {
                let a = polygon[i], b = polygon[(i + 1) % polygon.count]
                if (a.latitude > point.latitude) != (b.latitude > point.latitude),
                   point.longitude < (b.longitude - a.longitude) * (point.latitude - a.latitude) / (b.latitude - a.latitude) + a.longitude { inside.toggle() }
            }
            return inside
        }
    }
}

struct RoadFenceMonitor {
    private var wasInside = false
    private var misses = 0
    private var timestamp = Date.distantPast
    private(set) var outside = false

    mutating func update(inside: Bool?, timestamp: Date) -> Bool {
        guard timestamp > self.timestamp else { return false }
        self.timestamp = timestamp
        guard let inside else { misses = 0; return false }
        if inside { wasInside = true; outside = false; misses = 0; return false }
        misses += 1
        guard misses >= 2 else { return false }
        outside = true
        let exited = wasInside
        wasInside = false
        return exited
    }
}

@MainActor
final class RoadFenceStore: ObservableObject {
    static let shared = RoadFenceStore()
    @Published private(set) var geometry: RoadFenceGeometry?
    @Published private(set) var outside = false
    @Published private(set) var exitEvent = 0
    private var monitor = RoadFenceMonitor()

    func load(force: Bool = false) {
        guard force || geometry == nil else { return }
        struct Manifest: Decodable { let bounds: [Double]; let tileSize: Double; let tiles: [String] }
        var boxes: [[Double]] = []
        if let url = Bundle.main.url(forResource: "manifest", withExtension: "json", subdirectory: "local-road-tiles"),
           let data = try? Data(contentsOf: url), let m = try? JSONDecoder().decode(Manifest.self, from: data), m.bounds.count == 4, m.tileSize > 0 {
            for tile in m.tiles {
                let parts = tile.split(separator: "-").compactMap { Double($0) }
                guard parts.count == 2 else { continue }
                boxes.append([max(m.bounds[0], parts[0] * m.tileSize), max(m.bounds[1], parts[1] * m.tileSize),
                              min(m.bounds[2], (parts[0] + 1) * m.tileSize), min(m.bounds[3], (parts[1] + 1) * m.tileSize)])
            }
        }
        if let data = RouteDataUpdates.cachedData(RouteDataUpdates.roadsFile),
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let bounds = object["bounds"] as? [Double] { boxes.append(bounds) }
        guard !boxes.isEmpty else { return }
        let generated = RoadFenceGeometry(bounds: boxes) { longitude, latitude in
            (try? RouteEngine.convertLocation(latitude: latitude, longitude: longitude)) ?? .init(latitude: latitude, longitude: longitude)
        }
        guard !generated.edges.isEmpty else { return }
        geometry = generated
        monitor = RoadFenceMonitor()
        outside = false
    }

    func receive(_ fix: CurrentLocation.Fix) {
        guard fix.isUsableForNavigation() else { return }
        receive(point: fix.point, accuracy: fix.accuracy, timestamp: fix.timestamp)
    }

    func receive(point: CustomRoute.Point, accuracy: Double, timestamp: Date) {
        guard let geometry, (0...35).contains(accuracy), abs(timestamp.timeIntervalSinceNow) <= 20 else { return }
        if monitor.update(inside: geometry.contains(point), timestamp: timestamp) { exitEvent += 1 }
        if outside != monitor.outside { outside = monitor.outside }
    }
}
