import Foundation

struct TencentPlaceSuggestion: Decodable, Identifiable {
    private struct Location: Decodable {
        let lat: Double
        let lng: Double
    }

    private struct Response: Decodable {
        let status: Int
        let data: [TencentPlaceSuggestion]?
    }

    let id: String
    let title: String
    let address: String?
    private let location: Location?

    var point: CustomRoute.Point? {
        guard let location, (-90...90).contains(location.lat), (-180...180).contains(location.lng) else { return nil }
        return .init(latitude: location.lat, longitude: location.lng)
    }

    static func search(_ keyword: String, key: String) async throws -> [Self] {
        var endpoint = URLComponents(string: "https://apis.map.qq.com/ws/place/v1/suggestion")!
        endpoint.queryItems = [URLQueryItem(name: "keyword", value: keyword), .init(name: "key", value: key),
                               .init(name: "page_index", value: "1"), .init(name: "page_size", value: "8")]
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: endpoint.url!, timeoutInterval: 6))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let value = try JSONDecoder().decode(Response.self, from: data)
        guard value.status == 0 else { throw URLError(.badServerResponse) }
        var ids = Set<String>()
        var coordinates = Set<String>()
        var addresses = Set<[String]>()
        return (value.data ?? []).filter { place in
            guard let point = place.point, !place.title.isEmpty else { return false }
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
