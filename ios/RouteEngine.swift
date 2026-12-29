import Foundation
import JavaScriptCore
import zlib

/// Runs the shared planner in the app. JavaScriptCore and all callbacks stay on one queue.
final class RouteEngine: @unchecked Sendable {
    private struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private let queue = DispatchQueue(label: "SmartMap.RouteEngine", qos: .userInitiated)
    private var context: JSContext?
    private var continuation: CheckedContinuation<Data, Error>?
    private var cancelled = false
    private var requests: [UUID: URLSessionDataTask] = [:]
    private struct Endpoints: Decodable {
        let origin: CustomRoute.Point
        let destination: CustomRoute.Point
    }

    func resolveEndpoints(origin: String, destination: String, geocoderKey: String) async throws
        -> (CustomRoute.Point, CustomRoute.Point) {
        let data = try await execute(origin: origin, destination: destination, geocoderKey: geocoderKey,
                                     originMotion: nil, resolvesOnly: true)
        let endpoints = try JSONDecoder().decode(Endpoints.self, from: data)
        return (endpoints.origin, endpoints.destination)
    }

    func plan(origin: String, destination: String, geocoderKey: String, originMotion: [String: Double]? = nil) async throws -> Data {
        let weights = await LiveRouteNavigation.weights()
        return try await execute(origin: origin, destination: destination, geocoderKey: geocoderKey,
                                 originMotion: originMotion, resolvesOnly: false, weights: weights)
    }

    private func execute(origin: String, destination: String, geocoderKey: String,
                         originMotion: [String: Double]?, resolvesOnly: Bool, weights: String = "{}") async throws -> Data {
        var from = origin, to = destination
        if geocoderKey.isEmpty {
            from = (try? await LocalPlaceIndex.shared.resolve(origin)) ?? origin
            to = (try? await LocalPlaceIndex.shared.resolve(destination)) ?? destination
        }
        let endpoints = ["origin":from, "destination":to, "originLabel":origin, "destinationLabel":destination]
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    if self.cancelled {
                        continuation.resume(throwing: CancellationError())
                        return
                    }
                    self.continuation = continuation
                    var input: [String: Any] = endpoints
                    input["edgeWeights"] = try? JSONSerialization.jsonObject(with: Data(weights.utf8))
                    if let originMotion { input["originMotion"] = originMotion }
                    self.start(input: input, key: geocoderKey, resolvesOnly: resolvesOnly)
                }
            }
        } onCancel: {
            self.queue.async {
                self.cancelled = true
                self.finish(.failure(CancellationError()))
            }
        }
    }

    private func start(input: [String: Any], key: String, resolvesOnly: Bool) {
        do {
            guard let context = JSContext() else { throw Failure(message: "无法启动算路引擎。") }
            self.context = context
            installBridge(in: context)
            try SharedJS.install(["engine/route-planner", "engine/frontage", "engine/local-road-router", "utils/road-ahead",
                                  "utils/road-manifest", "utils/route-validation", "utils/spoken-guidance",
                                  "guide-voice/index", "utils/departure", "utils/road-weights",
                                  "utils/navigation", "utils/matches-departure", "ios-junctions"], in: context)
            context.evaluateScript("Object.assign(globalThis, modules['local-road-router'], modules['route-validation'], modules['matches-departure'], modules['ios-junctions'])")
            try Self.load("route-export", exports: ["exportCustomRoute"], in: context)
            try Self.load("ios-routing", imports: ["routeFromTileFiles", "routeOnLocalRoads", "maxRouteChoices", "matchesDeparture", "verifyCameras", "verifiedRoutes", "exportCustomRoute", "createJunctionIndex"],
                     exports: ["planForIOS", "resolveEndpointsForIOS"], in: context)
            let run = context.evaluateScript("""
                (input, key, resolvesOnly) => (resolvesOnly ? resolveEndpointsForIOS : planForIOS)(input, key)
                    .then(result => __smartMapComplete(JSON.stringify(result), null))
                    .catch(error => __smartMapComplete(null, error.message || String(error)))
                """)
            run?.call(withArguments: [input, key, resolvesOnly])
            if context.exception != nil || run == nil {
                throw Failure(message: "算路引擎无法启动规划。")
            }
        } catch {
            finish(.failure(error))
        }
    }

    // Reuse the tiny converter context across foreground location updates.
    @MainActor private static var conversionContext: JSContext?

    @MainActor
    static func convertLocation(latitude: Double, longitude: Double) throws -> CustomRoute.Point {
        let context: JSContext
        if let cached = conversionContext {
            context = cached
        } else {
            guard let fresh = JSContext() else { throw Failure(message: "无法启动坐标转换。") }
            try SharedJS.install(["engine/route-planner", "engine/frontage", "engine/local-road-router"], in: fresh)
            fresh.evaluateScript("globalThis.toGcj02 = modules['local-road-router'].toGcj02")
            conversionContext = fresh
            context = fresh
        }
        guard let result = context.objectForKeyedSubscript("toGcj02")?.call(
            withArguments: [["lat": latitude, "lon": longitude]]
        ), let value = result.toDictionary(),
              let lat = value["latitude"] as? Double, let lon = value["longitude"] as? Double,
              abs(lat) <= 90, abs(lon) <= 180 else {
            throw Failure(message: "坐标转换失败。")
        }
        return .init(latitude: lat, longitude: lon)
    }

    @MainActor
    static func navigationTurns(for coordinates: [CustomRoute.Point]) throws -> [RouteResult.Turn] {
        guard let context = JSContext() else { throw Failure(message: "无法解析路线转向。") }
        try SharedJS.install(["engine/route-planner"], in: context)
        context.evaluateScript("globalThis.createRouteReplay = modules['route-planner'].createRouteReplay")
        let points = coordinates.map { ["latitude": $0.latitude, "longitude": $0.longitude] }
        guard let replay = context.objectForKeyedSubscript("createRouteReplay")?.call(withArguments: [points]),
              let turns = replay.forProperty("turns")?.toArray() else {
            throw Failure(message: "路线缺少有效路段。")
        }
        let data = try JSONSerialization.data(withJSONObject: turns)
        return try JSONDecoder().decode([RouteResult.Turn].self, from: data)
    }

    private static func load(_ name: String, imports: [String] = [], exports: [String], in context: JSContext) throws {
        guard let url = Bundle.main.url(forResource: name, withExtension: "mjs"),
              let text = try? String(contentsOf: url, encoding: .utf8) else {
            throw Failure(message: "缺少算路模块 \(name)。")
        }
        // These bundled modules have named imports on single lines. Keep module scopes separate.
        let body = text.replacingOccurrences(of: #"(?m)^import [^\r\n]+[\r\n]+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?m)^export "#, with: "", options: .regularExpression)
        let dependencies = imports.isEmpty ? "" : "const {\(imports.joined(separator: ","))} = globalThis;"
        let source = "(function () {\(dependencies)\n\(body)\nObject.assign(globalThis, {\(exports.joined(separator: ","))});\n})();"
        context.evaluateScript(source, withSourceURL: url)
        if context.exception != nil {
            throw Failure(message: "无法加载算路模块 \(name)。")
        }
    }

    private func installBridge(in context: JSContext) {
        let asset: @convention(block) (String) -> String? = { path in
            try? Self.readAsset(path)
        }
        let request: @convention(block) (String, JSValue) -> Void = { [weak self] url, callback in
            self?.request(url, callback: callback)
        }
        let complete: @convention(block) (JSValue, JSValue) -> Void = { [weak self] output, error in
            guard let self else { return }
            if !error.isNull, let message = error.toString() {
                finish(.failure(Failure(message: message)))
            } else if !output.isNull, let json = output.toString() {
                finish(.success(Data(json.utf8)))
            } else {
                finish(.failure(Failure(message: "算路引擎返回了空结果。")))
            }
        }
        context.setObject(asset, forKeyedSubscript: "__smartMapAsset" as NSString)
        context.setObject(request, forKeyedSubscript: "__smartMapRequest" as NSString)
        context.setObject(complete, forKeyedSubscript: "__smartMapComplete" as NSString)
    }

    private func request(_ address: String, callback: JSValue) {
        guard continuation != nil, let url = URL(string: address),
              url.scheme == "https", url.host == "apis.map.qq.com",
              ["/ws/geocoder/v1/", "/ws/place/v1/suggestion"].contains(url.path(percentEncoded: true)) else {
            callback.call(withArguments: [0, NSNull(), "request"])
            return
        }
        let id = UUID()
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            queue.async {
                guard self.requests.removeValue(forKey: id) != nil else { return }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if let data, let body = String(data: data, encoding: .utf8), error == nil {
                    callback.call(withArguments: [status, body, NSNull()])
                } else {
                    let timeout = (error as? URLError)?.code == .timedOut
                    callback.call(withArguments: [status, NSNull(), timeout ? "timeout" : "request"])
                }
            }
        }
        requests[id] = task
        task.resume()
    }

    private func finish(_ result: Result<Data, Error>) {
        guard let continuation else { return }
        self.continuation = nil
        context = nil
        requests.values.forEach { $0.cancel() }
        requests.removeAll()
        continuation.resume(with: result)
    }

    private static func readAsset(_ path: String) throws -> String? {
        guard let root = Bundle.main.resourceURL else { return nil }
        let name = path.hasPrefix("./") ? String(path.dropFirst(2)) : path
        let json: Data
        if name == RouteDataUpdates.camerasFile {
            json = try RouteDataUpdates.mergedCameras()
        } else if name == RouteDataUpdates.roadsFile,
           let cached = RouteDataUpdates.cachedData(name) {
            json = cached
        } else if name.range(of: #"^local-road-tiles/\d+-\d+\.json$"#, options: .regularExpression) != nil {
            json = try gunzip(root.appendingPathComponent(name + ".gz"))
        } else if ["local-road-tiles/manifest.json", "cardududu-cameras.json"].contains(name) {
            json = try Data(contentsOf: root.appendingPathComponent(name))
        } else {
            return nil
        }
        return String(data: json, encoding: .utf8)
    }

    static func gunzip(_ url: URL) throws -> Data {
        guard let file = gzopen(url.path, "rb") else { throw Failure(message: "无法读取本地路网分块。") }
        defer { gzclose(file) }
        var output = Data()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        let capacity = UInt32(buffer.count)
        while true {
            let count = gzread(file, &buffer, capacity)
            guard count >= 0, output.count < 20 * 1024 * 1024 else {
                throw Failure(message: "本地路网分块损坏。")
            }
            if count == 0 { return output }
            output.append(contentsOf: buffer.prefix(Int(count)))
        }
    }
}

/// Only the packaged CommonJS modules listed by each caller are loaded.
/// Each context is confined to a single queue. No JS source comes from the network.
enum SharedJS {
    static func install(_ names: [String], in context: JSContext) throws {
        context.evaluateScript("""
            const modules = Object.create(null);
            function require(path) {
                const key = path.split('/').pop();
                if (!modules[key]) throw Error('Missing module: ' + path);
                return modules[key];
            }
            """)
        for name in names {
            guard let url = Bundle.main.url(forResource: name, withExtension: "js", subdirectory: "shared") else {
                throw CocoaError(.fileNoSuchFile)
            }
            let body = try String(contentsOf: url, encoding: .utf8)
            let key = url.deletingPathExtension().lastPathComponent
            context.evaluateScript("""
                modules['\(key)'] = (function(module,require){
                \(body)
                return module.exports;
                })({exports:{}},require);
                """, withSourceURL: url)
            if let error = context.exception {
                throw NSError(domain: "SmartMap.JS", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "\(name) 加载失败 \(error)"])
            }
        }
    }
}
