import Combine
import Foundation

enum EndpointField: Hashable { case origin, destination }

struct SuggestionQuery: Equatable {
    let field: EndpointField
    let keyword: String
}

@MainActor
final class PlaceSearchModel: ObservableObject {
    @Published private(set) var suggestions: [TencentPlaceSuggestion] = []
    @Published private(set) var loadedQuery: SuggestionQuery?
    @Published private(set) var suggestionFailed = false

    private struct CacheKey: Hashable {
        let keyword: String
        let apiKey: String
    }

    private var lastSuggestionRequest: ContinuousClock.Instant?
    private var suggestionCache: [CacheKey: [TencentPlaceSuggestion]] = [:]

    func load(_ query: SuggestionQuery?, key: String, debounce: Duration = .milliseconds(350),
              isCurrent: () -> Bool) async {
        guard let query else { return }
        let cacheKey = CacheKey(keyword: query.keyword, apiKey: key)
        guard !Task.isCancelled, isCurrent() else { return }
        if let cached = suggestionCache[cacheKey] {
            suggestions = cached
            suggestionFailed = false
            loadedQuery = query
            return
        }
        do {
            // Debounce typing and cap outgoing requests even when typing slowly.
            let clock = ContinuousClock()
            var deadline = clock.now.advanced(by: debounce)
            if let lastSuggestionRequest {
                deadline = max(deadline, lastSuggestionRequest.advanced(by: .milliseconds(800)))
            }
            try await clock.sleep(until: deadline)
            try Task.checkCancellation()
            guard isCurrent() else { return }
            lastSuggestionRequest = clock.now
            let places = try await TencentPlaceSuggestion.search(query.keyword, key: key)
            try Task.checkCancellation()
            guard isCurrent() else { return }
            if !places.isEmpty {
                if suggestionCache.count >= 20 { suggestionCache.removeAll(keepingCapacity: true) }
                suggestionCache[cacheKey] = places
            }
            suggestions = places
            suggestionFailed = false
        } catch {
            guard !Task.isCancelled, isCurrent() else { return }
            suggestions = []
            suggestionFailed = true
        }
        loadedQuery = query
    }
}
