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
