import XCTest

final class SmartMapUITests: XCTestCase {
    private func assertTripReadout(_ app: XCUIApplication, landscape: Bool,
                                   file: StaticString = #filePath, line: UInt = #line) {
        let elements = app.descendants(matching: .any)
        let speed = elements["navigationSpeed"]
        let remaining = elements["navigationRemainingDistance"]
        let arrival = elements["navigationArrivalTime"]
        guard arrival.waitForExistence(timeout: 3), speed.exists, remaining.exists else {
            return XCTFail("缺少车速、剩余距离或预计到达时间", file: file, line: line)
        }
        let (s, d, t) = (speed.frame, remaining.frame, arrival.frame)
        XCTAssertLessThan(s.midX, d.midX, file: file, line: line)
        if landscape {
            XCTAssertLessThan(s.midX, t.midX, file: file, line: line)
            XCTAssertLessThan(d.midY, t.midY, file: file, line: line)
        } else {
            XCTAssertLessThan(d.midX, t.midX, file: file, line: line)
            XCTAssertEqual(s.midY, d.midY, accuracy: 5, file: file, line: line)
            XCTAssertEqual(d.midY, t.midY, accuracy: 5, file: file, line: line)
            XCTAssertLessThanOrEqual(elements["navigationTripStatus"].frame.height, 46, file: file, line: line)
        }
    }

    private func assertMapFillsWindow(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let surface = app.descendants(matching: .any)["routeMapSurface"]
        let fillsWindow = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard surface.exists else { return false }
            let window = app.frame
            let map = surface.frame
            return abs(map.minX - window.minX) < 2 && abs(map.minY - window.minY) < 2 &&
                abs(map.maxX - window.maxX) < 2 && abs(map.maxY - window.maxY) < 2
        }, object: surface)
        XCTAssertEqual(XCTWaiter.wait(for: [fillsWindow], timeout: 5), .completed, file: file, line: line)
    }

    func testSwappingLocatedOriginKeepsItsDisplayName() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["useCurrentLocation"].tap()
        let origin = app.textFields["origin"]
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let value = origin.value as? String else { return false }
            return !value.isEmpty && value != "起点"
        }, object: origin)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 20), .completed)
        let name = origin.value as? String ?? ""
        XCTAssertNil(name.range(of: #"^\s*[+-]?\d+(?:\.\d+)?\s*[,，]"#, options: .regularExpression))
        app.buttons["交换起终点"].tap()
        let destination = app.buttons["destination"]
        let swappedName = destination.value as? String ?? ""
        XCTAssertFalse(swappedName.isEmpty)
        XCTAssertNil(swappedName.range(of: #"^\s*[+-]?\d+(?:\.\d+)?\s*[,，]"#, options: .regularExpression))
        if name != "当前位置" { XCTAssertEqual(swappedName, name) }
        app.buttons["交换起终点"].tap()
        let restored = origin.value as? String ?? ""
        XCTAssertFalse(restored.isEmpty)
        XCTAssertNil(restored.range(of: #"^\s*[+-]?\d+(?:\.\d+)?\s*[,，]"#, options: .regularExpression))
        app.buttons["planRoute"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 60))
    }

    func testShowsFourSelectableRoutes() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["planRoute"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["routeOption0"].isSelected)
        XCTAssertTrue(app.buttons["routeOption1"].exists)
        XCTAssertTrue(app.buttons["routeOption2"].exists)
        XCTAssertTrue(app.buttons["routeOption3"].exists)
        XCTAssertFalse(app.buttons["routeOption4"].exists)
        app.buttons["routeOption3"].tap()
        XCTAssertTrue(app.buttons["routeOption3"].isSelected)
        XCTAssertTrue(app.buttons["更换出口"].exists)
        app.buttons["routeOption1"].tap()
        XCTAssertTrue(app.buttons["routeOption1"].isSelected)
        XCTAssertFalse(app.buttons["routeOption0"].isSelected)
        XCTAssertTrue(app.buttons["开始导航"].exists)
    }

    func testSelectsPlaceFromTencentSuggestions() {
        let app = XCUIApplication()
        app.launch()
        let destination = app.buttons["destination"]
        let existingAddress = destination.value as? String ?? ""
        destination.tap()
        let input = app.textFields["destinationSearchInput"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        if !existingAddress.isEmpty {
            XCTAssertEqual(input.value as? String, existingAddress)
            input.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existingAddress.count))
        }
        input.typeText("北京南站")
        let selection = app.buttons.matching(identifier: "destinationSearchResult").firstMatch
        XCTAssertTrue(selection.waitForExistence(timeout: 15))
        let title = selection.label.components(separatedBy: ",").first ?? selection.label
        selection.tap()
        XCTAssertFalse(selection.exists)
        XCTAssertTrue(app.buttons["planRoute"].isEnabled)
        XCTAssertTrue(title.contains(destination.value as? String ?? "北京南站"))
    }

    func testPlansAndReplaysExistingLocalRoute() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launch()

        app.buttons["设置"].tap()
        XCTAssertTrue(app.staticTexts["位置"].exists)
        XCTAssertTrue(app.switches["锁屏时继续更新导航进度"].exists)
        XCTAssertTrue(app.buttons["打开 iPhone 系统设置"].exists)
        app.buttons["完成"].tap()

        app.buttons["planRoute"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 45))
        XCTAssertFalse(app.otherElements["maneuverCard"].exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label ENDSWITH %@", " 公里")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "约 ")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["北京市联想全球总部 → 北京市龙跃苑四区"].exists)
        XCTAssertTrue(app.staticTexts["已通过避让复核"].exists)
        app.buttons["路线详情"].tap()
        XCTAssertTrue(app.navigationBars["路线详情"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.otherElements["maneuverCard"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationInstruction"].exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "条可驶出道路")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "有信号灯")).firstMatch.exists)

        app.buttons["完成"].tap()
        let simulate = app.buttons["模拟开车"]
        if !simulate.isHittable { app.swipeUp() }
        simulate.tap()
        XCTAssertTrue(app.otherElements["maneuverCard"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationInstruction"].exists)
        assertTripReadout(app, landscape: false)
        XCTAssertTrue(app.descendants(matching: .any)["navigationTripEstimate"].exists)
        XCTAssertFalse(app.buttons["navigationSound"].exists)
        XCTAssertFalse(app.buttons["暂停模拟"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationProgress"].exists)
        XCTAssertFalse(app.buttons["全程概览"].exists)
        let snapshot = XCTAttachment(screenshot: app.screenshot())
        snapshot.name = "行驶中的导航界面"
        snapshot.lifetime = .keepAlways
        add(snapshot)
        let status = app.descendants(matching: .any)["navigationTripStatus"]
        status.tap()
        XCTAssertTrue(app.buttons["navigationSound"].waitForExistence(timeout: 3))
        app.buttons["暂停模拟"].tap()
        XCTAssertTrue(app.buttons["继续模拟"].exists)

        let options = app.buttons["导航设置"]
        options.tap()
        app.buttons["全程概览"].tap()
        app.buttons["resumeNavigation"].tap()
        status.tap()
        app.buttons["退出导航"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].exists)
        app.buttons["返回"].tap()
        XCTAssertTrue(app.buttons["planRoute"].exists)
    }

    func testLandscapePreviewAndNavigationControls() {
        let device = XCUIDevice.shared
        defer { device.orientation = .portrait }
        device.orientation = .portrait
        let app = XCUIApplication()
        app.launch()
        app.buttons["planRoute"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 60))
        assertMapFillsWindow(app)
        device.orientation = .landscapeLeft
        let elements = app.descendants(matching: .any)
        let panel = elements["routeSidePanel"]
        XCTAssertTrue(panel.waitForExistence(timeout: 5))
        assertMapFillsWindow(app)
        XCTAssertLessThan(panel.frame.width, app.frame.width * 0.5)
        XCTAssertTrue(app.buttons["开始导航"].isHittable)
        app.buttons["模拟开车"].tap()
        let progress = elements["navigationProgress"]
        XCTAssertTrue(progress.waitForExistence(timeout: 5))
        assertMapFillsWindow(app)
        XCTAssertGreaterThan(progress.frame.midX, app.frame.midX)
        let status = elements["navigationTripStatus"]
        let maneuver = elements["maneuverCard"]
        XCTAssertGreaterThan(status.frame.minX, app.frame.midX)
        XCTAssertLessThan(maneuver.frame.maxX, status.frame.minX)
        XCTAssertEqual(status.frame.minY, maneuver.frame.minY, accuracy: 10)
        XCTAssertLessThan(status.frame.maxY, progress.frame.minY)
        assertTripReadout(app, landscape: true)
        let controls = elements["navigationControls"]
        XCTAssertFalse(controls.exists)
        let mapPoint = app.coordinate(withNormalizedOffset: CGVector(dx: 0.79, dy: 0.48))
        mapPoint.tap()
        XCTAssertTrue(controls.waitForExistence(timeout: 3))
        mapPoint.tap()
        XCTAssertTrue(controls.waitForNonExistence(timeout: 3))
        status.tap()
        XCTAssertTrue(controls.waitForExistence(timeout: 3))
        XCTAssertTrue(controls.waitForNonExistence(timeout: 9))
        status.tap()
        app.buttons["暂停模拟"].tap()
        XCTAssertTrue(app.buttons["继续模拟"].exists)
        assertMapFillsWindow(app)
        let snapshot = XCTAttachment(screenshot: app.screenshot())
        snapshot.name = "横屏导航与临时操作栏"
        snapshot.lifetime = .keepAlways
        add(snapshot)
        device.orientation = .landscapeRight
        XCTAssertTrue(panel.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(status.frame.minX, app.frame.midX)
        XCTAssertLessThan(controls.frame.maxY, progress.frame.minY)
        device.orientation = .portrait
        XCTAssertTrue(panel.waitForNonExistence(timeout: 5))
        assertMapFillsWindow(app)
        let lanes = elements["laneGuidance"]
        let guidanceBottom = lanes.exists ? lanes.frame.maxY : maneuver.frame.maxY
        XCTAssertGreaterThan(status.frame.minY, guidanceBottom)
        XCTAssertLessThan(status.frame.minY - guidanceBottom, 24)
        XCTAssertLessThanOrEqual(status.frame.maxY, controls.frame.minY)
        assertTripReadout(app, landscape: false)
        XCTAssertTrue(app.buttons["继续模拟"].isHittable)
        app.buttons["退出导航"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 5))
    }
}
