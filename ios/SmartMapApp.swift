import SwiftUI
import UIKit

@main
struct SmartMapApp: App {
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RouteScreen().tint(NavigationPalette.accent)
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            UIApplication.shared.isIdleTimerDisabled = phase == .active
        }
    }
}
