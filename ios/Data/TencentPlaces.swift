import Foundation

struct TencentPlaceSuggestion: Decodable, Identifiable {
    private struct Location: Decodable {
        let lat: Double
        let lng: Double
    }

    enum SearchError: LocalizedError {
        case http(Int)
        case service(Int)
        case invalidResponse

        var errorDescription: String? {
            switch self {
            case .http(let code): return "腾讯地点搜索请求失败（HTTP \(code)）"
            case .service(let code):
                switch code {
                case 110...113, 190, 199, 301, 311: return "腾讯地点搜索授权异常（\(code)）"
                case 120: return "搜索过于频繁，请稍后重试（120）"
                case 121: return "今日腾讯地点搜索额度已用完（121）"
                default: return "腾讯地点搜索暂不可用（\(code)）"
                }
            case .invalidResponse: return "腾讯地点搜索返回的数据无法解析"
            }
        }
    }

    private struct Response: Decodable {
        // A bad row must not discard other selectable places in the response.
        struct Row: Decodable {
            let place: TencentPlaceSuggestion?
            init(from decoder: Decoder) { place = try? TencentPlaceSuggestion(from: decoder) }
        }

        let places: [TencentPlaceSuggestion]
        enum CodingKeys: CodingKey { case status, data }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            let status = try values.decode(Int.self, forKey: .status)
            if status == 347 { places = []; return }
            guard status == 0 else { throw SearchError.service(status) }
            let rows = try values.decode([Row].self, forKey: .data)
            places = rows.compactMap(\.place)
            if !rows.isEmpty && places.isEmpty { throw SearchError.invalidResponse }
        }
    }

    let id: String
    let title: String
    let address: String?
    private let location: Location?

    var point: CustomRoute.Point? {
        guard let location, (-90...90).contains(location.lat), (-180...180).contains(location.lng) else { return nil }
        return .init(latitude: location.lat, longitude: location.lng)
    }

    static func search(_ keyword: String, key: String, session: URLSession = .shared) async throws -> [Self] {
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/place/v1/suggestion")!
        endpoint.queryItems = [URLQueryItem(name: "keyword", value: keyword), .init(name: "key", value: key),
                               .init(name: "page_index", value: "1"), .init(name: "page_size", value: "8")]
        guard let url = endpoint.url else { throw URLError(.badURL) }
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw SearchError.invalidResponse }
        guard http.statusCode == 200 else { throw SearchError.http(http.statusCode) }
        let value: Response
        do { value = try JSONDecoder().decode(Response.self, from: data) }
        catch is DecodingError { throw SearchError.invalidResponse }
        var ids = Set<String>()
        var coordinates = Set<String>()
        var addresses = Set<[String]>()
        return value.places.filter { place in
            guard let point = place.point, !place.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            let address = place.address?.filter { !$0.isWhitespace } ?? ""
            let label = [place.title.filter { !$0.isWhitespace }, address]
            let coordinate = point.destinationCoordinateKey
            guard !ids.contains(place.id), !coordinates.contains(coordinate),
                  address.isEmpty || !addresses.contains(label) else { return false }
            ids.insert(place.id)
            coordinates.insert(coordinate)
            if !address.isEmpty { addresses.insert(label) }
            return true
        }
    }
}

struct TencentRoadLabels {
    let intersection: String?
    let street: String?
    let address: String?

    private struct Response: Decodable {
        struct Result: Decodable {
            struct FormattedAddresses: Decodable {
                let recommend: String?
            }

            struct Reference: Decodable {
                struct Place: Decodable {
                    let title: String?
                    let distance: Double?

                    enum CodingKeys: String, CodingKey {
                        case title
                        case distance = "_distance"
                    }
                }

                let crossroad: Place?
                let street: Place?
            }

            let addressReference: Reference?
            let address: String?
            let formattedAddresses: FormattedAddresses?

            enum CodingKeys: String, CodingKey {
                case addressReference = "address_reference"
                case address
                case formattedAddresses = "formatted_addresses"
            }
        }

        let status: Int
        let result: Result?
    }

    static func near(_ point: CustomRoute.Point, key: String) async throws -> TencentRoadLabels {
        guard !key.isEmpty else { throw URLError(.badURL) }
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/geocoder/v1/")!
        let location = String(format: "%.6f,%.6f", locale: Locale(identifier: "en_US_POSIX"),
                              point.latitude, point.longitude)
        endpoint.queryItems = [.init(name: "location", value: location), .init(name: "get_poi", value: "0"),
                               .init(name: "key", value: key)]
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: endpoint.url!, timeoutInterval: 5))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let value = try JSONDecoder().decode(Response.self, from: data)
        guard value.status == 0 else { throw URLError(.badServerResponse) }
        let reference = value.result?.addressReference

        func title(of place: Response.Result.Reference.Place?, within meters: Double) -> String? {
            guard let distance = place?.distance, (0...meters).contains(distance),
                  let name = place?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
            return name
        }

        let address = [value.result?.address, value.result?.formattedAddresses?.recommend]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
        return TencentRoadLabels(intersection: title(of: reference?.crossroad, within: 30),
                                 street: title(of: reference?.street, within: 20), address: address)
    }
}


extension CustomRoute.Point {
    var destinationCoordinateKey: String {
        String(format: "%.5f,%.5f", locale: Locale(identifier: "en_US_POSIX"), latitude, longitude)
    }
}

import JavaScriptCore

/// Retain the decoded indexes off the UI thread, only after a local lookup.
actor LocalPlaceIndex {
    static let shared = LocalPlaceIndex()
    private var context: JSContext?

    func search(_ query: String) throws -> [TencentPlaceSuggestion] {
        try Task.checkCancellation()
        if context == nil {
            guard let js = JSContext() else { throw CocoaError(.coderInvalidValue) }
            try SharedJS.install(["utils/place-search"], in: js)
            let indexes = try ["roads", "places"].map { name -> String in
                guard let url = Bundle.main.url(forResource: name, withExtension: "json.gz", subdirectory: "shared")
                    else { throw CocoaError(.fileNoSuchFile) }
                return String(decoding: try RouteEngine.gunzip(url), as: UTF8.self)
            }
            js.evaluateScript("modules['place-search'].install")?.call(withArguments: indexes)
            guard js.exception == nil else { throw CocoaError(.coderReadCorrupt) }
            context = js
        }
        try Task.checkCancellation()
        guard let json = context?.evaluateScript("modules['place-search'].suggestions")?
            .call(withArguments: [query])?.toString() else { throw CocoaError(.coderInvalidValue) }
        return try JSONDecoder().decode([TencentPlaceSuggestion].self, from: Data(json.utf8))
    }

    func resolve(_ input: String) throws -> String {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.contains(",") || name.contains("，") || name.isEmpty { return input }
        let matches = try search(name).filter { $0.title == name || $0.address == name }
        return matches.count == 1 ? matches[0].point?.routeInput ?? input : input
    }
}
