import Combine
import Foundation

@MainActor
final class PlaceSearchModel: ObservableObject {
    @Published private(set) var suggestions: [TencentPlaceSuggestion] = []
    @Published private(set) var loadedQuery: String?
    @Published private(set) var searchNotice: String?

    private struct CacheKey: Hashable {
        let keyword: String
        let apiKey: String
    }

    private let session: URLSession
    private var lastSuggestionRequest: ContinuousClock.Instant?
    private var suggestionCache: [CacheKey: [TencentPlaceSuggestion]] = [:]

    init(session: URLSession = .shared) {
        self.session = session
    }

    func load(_ query: String?, key: String, debounce: Duration = .milliseconds(350),
              isCurrent: () -> Bool) async {
        guard let query else { return }
        let cacheKey = CacheKey(keyword: query, apiKey: key)
        guard !Task.isCancelled, isCurrent() else { return }
        if let cached = suggestionCache[cacheKey] {
            suggestions = cached
            searchNotice = nil
            loadedQuery = query
            return
        }
        var onlineFailure: String?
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
            var places: [TencentPlaceSuggestion] = []
            if key.isEmpty {
                onlineFailure = "未配置腾讯地点搜索 Key"
            } else {
                lastSuggestionRequest = clock.now
                do {
                    places = try await TencentPlaceSuggestion.search(query, key: key, session: session)
                } catch let error as TencentPlaceSuggestion.SearchError {
                    onlineFailure = error.localizedDescription
                } catch let error as URLError {
                    onlineFailure = error.code == .timedOut ? "在线搜索超时" : "在线搜索连接失败（\(error.errorCode)）"
                } catch {
                    onlineFailure = "在线搜索暂不可用"
                }
            }
            try Task.checkCancellation()
            guard isCurrent() else { return }
            let local = places.isEmpty
            if local { places = try await LocalPlaceIndex.shared.search(query) }
            try Task.checkCancellation()
            guard isCurrent() else { return }
            if !places.isEmpty && !local {
                if suggestionCache.count >= 20 { suggestionCache.removeAll(keepingCapacity: true) }
                suggestionCache[cacheKey] = places
            }
            suggestions = places
            if places.isEmpty {
                searchNotice = onlineFailure.map { "\($0)，本地未找到匹配地点" }
            } else {
                searchNotice = local ? (onlineFailure.map { "\($0)，显示本地结果" } ?? "本地搜索结果") : nil
            }
        } catch {
            guard !Task.isCancelled, isCurrent() else { return }
            suggestions = []
            searchNotice = [onlineFailure, "本地地点索引不可用"].compactMap { $0 }.joined(separator: "，")
        }
        loadedQuery = query
    }
}
