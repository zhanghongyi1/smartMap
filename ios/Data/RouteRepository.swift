import Foundation

enum RouteRepository {
    struct Favorite: Codable, Identifiable {
        let departure: CustomRoute.Point
        let route: RouteResult
        let savedAt: Date

        var id: String {
            let destination = route.destinationCoordinate ?? route.route.coordinates.last
            return departure.destinationCoordinateKey + "→" + (destination?.destinationCoordinateKey ?? "")
        }
    }

    static func loadFavorites() throws -> [Favorite] {
        let url = try favoritesURL()
        guard FileManager.default.fileExists(atPath: url.path) else { return [] }
        return try JSONDecoder().decode([Favorite].self, from: Data(contentsOf: url))
    }

    static func saveFavorites(_ favorites: [Favorite]) throws {
        try JSONEncoder().encode(favorites).write(to: favoritesURL(), options: .atomic)
    }

    private static func favoritesURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true)
            .appendingPathComponent("smartmap-favorite-routes.json")
    }

    static func plan(from origin: String, to destination: String, geocoderKey: String,
                     originMotion: [String: Double]?, originName: String?, destinationName: String?) async throws -> RouteResult {
        let data = try await RouteEngine().plan(origin: origin, destination: destination,
                                                geocoderKey: geocoderKey, originMotion: originMotion)
        try Task.checkCancellation()
        var result = try JSONDecoder().decode(RouteResult.self, from: data)
        guard result.isVerifiedLocalRoute, result.alternatives?.allSatisfy(\.isVerifiedLocalRoute) != false else {
            throw VerificationError()
        }
        applyNames(to: &result.route, origin: originName, destination: destinationName)
        if var alternatives = result.alternatives {
            for index in alternatives.indices {
                applyNames(to: &alternatives[index].route, origin: originName, destination: destinationName)
            }
            result.alternatives = alternatives
        }
        return result
    }

    @MainActor
    static func importRoute(at url: URL) throws -> RouteResult {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let route = try CustomRoute.load(Data(contentsOf: url))
        let turns = try RouteEngine.navigationTurns(for: route.coordinates)
        return RouteResult(route: route, turns: turns, distanceMeters: RouteTrack(route).length,
                           durationSeconds: nil, originGapMeters: nil, destinationGapMeters: nil,
                           points: [], blockerCount: 0, needsReview: true)
    }

    private struct VerificationError: LocalizedError {
        var errorDescription: String? { "路线未通过本地算路和避让复核。" }
    }

    private static func applyNames(to route: inout CustomRoute, origin: String?, destination: String?) {
        if let origin { route.originName = origin }
        if let destination { route.destinationName = destination }
    }
}
