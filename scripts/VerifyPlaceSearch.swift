import Foundation

// Exercise the real request and view model without using an account or contacting Tencent.
private final class SuggestionStub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        precondition(url.host == "apis.map.qq.com" && url.path == "/ws/place/v1/suggestion")
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        precondition(value("key") == "test-only" && value("page_size") == "8")
        let body: String
        var code = 200
        switch value("keyword") {
        case "北京南站", "联想全球总部东区":
            body = """
            {"status":0,"data":[null,{"id":"bad","location":{}},
             {"id":"ok","title":"在线匹配","address":"北京市","location":{"lat":39.8,"lng":116.4}},
             {"id":"dup","title":"重复坐标","location":{"lat":39.8,"lng":116.4}}]}
            """
        case "龙跃苑四区": body = #"{"status":120,"data":{}}"#
        case "空结果XYZ": body = #"{"status":347}"#
        case "无权限XYZ": body = #"{"status":199,"message":"sensitive test-only"}"#
        case "坏响应XYZ": body = "not json"
        case "服务错误XYZ": code = 503; body = ""
        case "超时XYZ":
            client?.urlProtocol(self, didFailWithError: URLError(.timedOut))
            return
        default: fatalError("Unexpected search request")
        }
        let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
func verifyPlaceSearch() async {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SuggestionStub.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }

    func load(_ query: String, key: String = "test-only") async -> PlaceSearchModel {
        let model = PlaceSearchModel(session: session)
        await model.load(query, key: key, debounce: .zero) { true }
        precondition(model.loadedQuery == query)
        return model
    }

    for query in ["北京南站", "联想全球总部东区"] {
        let model = await load(query)
        precondition(model.suggestions.map(\.id) == ["ok"] && model.searchNotice == nil)
        precondition(model.suggestions.first?.point?.longitude == 116.4)
        await model.load("过期输入", key: "test-only", debounce: .zero) { false }
        precondition(model.loadedQuery == query)
    }
    let offline = await load("北京南站", key: "")
    precondition(!offline.suggestions.isEmpty && offline.searchNotice?.contains("未配置") == true)
    let limited = await load("龙跃苑四区")
    precondition(!limited.suggestions.isEmpty && limited.searchNotice?.contains("120") == true)
    let empty = await load("空结果XYZ")
    precondition(empty.suggestions.isEmpty && empty.searchNotice == nil)
    for (query, expected) in [("无权限XYZ","199"), ("坏响应XYZ","解析"), ("服务错误XYZ","503"), ("超时XYZ","超时")] {
        let model = await load(query)
        precondition(model.suggestions.isEmpty && model.searchNotice?.contains(expected) == true)
        precondition(model.searchNotice?.contains("test-only") == false)
    }
    let cancelled = Task { await offline.load("取消输入", key: "test-only") { true } }
    cancelled.cancel()
    await cancelled.value
    precondition(offline.loadedQuery == "北京南站")
    print("Place search request, online priority, errors, offline fallback and cancellation passed.")
}
