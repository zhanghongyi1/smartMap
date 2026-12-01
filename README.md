# SmartMap iOS

支持 iOS 17 及以上。应用内置北京及周边的 OpenStreetMap 路网，可在设备上规划路线。

1. 在仓库根目录运行 `sh ios/install-tencent-map-sdk.sh` 安装腾讯地图 SDK。
2. 用 Xcode 打开 `ios/SmartMap.xcodeproj`，选择 SmartMap 和 iPhone 模拟器后运行。真机运行时请在 Signing & Capabilities 选择自己的开发团队。
3. 如需腾讯在线地图服务，在本地 Xcode 构建设置中配置用户自定义变量 `TENCENT_WEB_SERVICE_KEY`。原生交互地图的单独 SDK Key 可在 App 的「设置 → 地图显示」中填写。

在仓库根目录运行 `node --test ios-local-planning.test.mjs route-planner.test.mjs road-fence.test.mjs` 可验证本地算路和围栏逻辑。路网来源和更新方式见 [路线规划说明](ROUTING.md)。
