import Foundation
import CoreLocation

/// An app-owned route. These GCJ-02 coordinates are suitable for a Tencent map overlay.
struct CustomRoute: Codable {
    struct Point: Codable, Hashable {
        let latitude: Double
        let longitude: Double

        var coordinate: CLLocationCoordinate2D {
            CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
        }

        var routeInput: String {
            String(format: "%.6f, %.6f", locale: Locale(identifier: "en_US_POSIX"), longitude, latitude)
        }
    }

    enum Source: String, Codable {
        case local
        case wholeRoute = "whole-route"
        case verifiedSegments = "verified-segments"
    }

    let version: Int
    let coordinateSystem: String
    let source: Source
    var originName: String
    var destinationName: String
    let coordinates: [Point]

    enum ImportError: Error {
        case unsupportedFormat
        case invalidCoordinates
    }

    static func load(_ data: Data) throws -> CustomRoute {
        let route = try JSONDecoder().decode(Self.self, from: data)
        guard route.version == 1, route.coordinateSystem == "GCJ-02" else {
            throw ImportError.unsupportedFormat
        }
        guard let first = route.coordinates.first,
              route.coordinates.allSatisfy({ CLLocationCoordinate2DIsValid($0.coordinate) }),
              route.coordinates.contains(where: { $0 != first }) else {
            throw ImportError.invalidCoordinates
        }
        return route
    }
}
