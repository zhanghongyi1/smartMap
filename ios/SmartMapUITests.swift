import XCTest

final class SmartMapUITests: XCTestCase {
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

    func testShowsTwoSelectableRoutes() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["planRoute"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].waitForExistence(timeout: 60))
        XCTAssertTrue(app.buttons["routeOption0"].isSelected)
        XCTAssertTrue(app.buttons["routeOption1"].exists)
        XCTAssertFalse(app.buttons["routeOption2"].exists)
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
        XCTAssertTrue(app.descendants(matching: .any)["navigationSpeed"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationTripEstimate"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationProgress"].exists)
        XCTAssertTrue(app.buttons["车头朝上"].exists)
        XCTAssertTrue(app.buttons["暂停模拟"].exists)
        let snapshot = XCTAttachment(screenshot: app.screenshot())
        snapshot.name = "行驶中的导航界面"
        snapshot.lifetime = .keepAlways
        add(snapshot)
        app.buttons["暂停模拟"].tap()
        XCTAssertTrue(app.buttons["继续模拟"].exists)

        let overview = app.buttons["全程概览"]
        overview.tap()
        XCTAssertFalse(overview.exists)
        let resume = app.buttons["resumeNavigationCamera"]
        XCTAssertEqual(resume.label, "继续导航")
        resume.tap()
        XCTAssertTrue(overview.exists)
        app.buttons["退出导航"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].exists)
        app.buttons["返回"].tap()
        XCTAssertTrue(app.buttons["planRoute"].exists)
    }
}
