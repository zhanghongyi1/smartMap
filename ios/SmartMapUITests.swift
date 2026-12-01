import XCTest

final class SmartMapUITests: XCTestCase {
    func testSelectsPlaceFromTencentSuggestions() {
        let app = XCUIApplication()
        app.launch()
        let destination = app.textFields["destination"]
        destination.tap()
        let count = (destination.value as? String)?.count ?? 0
        destination.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: count) + "Shenzhen")
        let selection = app.buttons.matching(identifier: "tencentPlaceSuggestion").firstMatch
        XCTAssertTrue(selection.waitForExistence(timeout: 15))
        let title = selection.label.components(separatedBy: ",").first ?? selection.label
        selection.tap()
        XCTAssertFalse(selection.exists)
        XCTAssertTrue(app.buttons["planRoute"].isEnabled)
        XCTAssertTrue(title.contains(destination.value as? String ?? "Shenzhen"))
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
        XCTAssertTrue(app.otherElements["maneuverCard"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["navigationInstruction"].exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label ENDSWITH %@", " 公里")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "约 ")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["北京市联想全球总部 → 北京市龙跃苑四区"].exists)
        XCTAssertTrue(app.staticTexts["已通过避让复核"].exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "条可驶出道路")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "有信号灯")).firstMatch.exists)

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
        app.buttons["车头朝上"].tap()
        XCTAssertTrue(overview.exists)
        app.buttons["退出导航"].tap()
        XCTAssertTrue(app.navigationBars["路线预览"].exists)
        app.buttons["返回"].tap()
        XCTAssertTrue(app.buttons["planRoute"].exists)
    }
}
