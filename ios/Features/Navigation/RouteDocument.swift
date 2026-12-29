import Foundation
import CoreTransferable
import UniformTypeIdentifiers

struct RouteDocument: Transferable {
    let data: Data

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .json) { $0.data }
            .suggestedFileName("smartmap-route")
    }
}

extension RouteDocument {
    static func export(_ result: RouteResult) throws -> Data {
        // Keep the existing flat CustomRoute format readable by old imports.
        let data = try JSONEncoder().encode(result.route)
        guard var object = try JSONSerialization.jsonObject(with: data) as? [String:Any] else { return data }
        let encoder = JSONEncoder()
        func include<T: Encodable>(_ value: T?, as key: String) throws {
            if let value { object[key] = try JSONSerialization.jsonObject(with: encoder.encode(value)) }
        }
        try include(result.roadLaneCounts, as: "roadLaneCounts")
        try include(result.roadSections, as: "roadSections")
        try include(result.turns, as: "turns")
        try include(result.junctions, as: "junctions")
        try include(result.guidanceSteps, as: "guidanceSteps")
        try include(result.trafficSignals, as: "trafficSignals")
        return try JSONSerialization.data(withJSONObject: object)
    }
}
