# SmartMap

腾讯地图与本地道路规划实验，包含 Web 页面和 iOS 应用。本地路网覆盖北京市全境，并保留区域提取包内的边界周边道路。

## Web 运行

安装 Node.js，将 `.env.example` 复制为 `.env.local` 并填写自己的腾讯地图 Key，然后运行：

```sh
node experiment-server.mjs
```

打开 http://127.0.0.1:8788/experiment 。本地路网模式使用 `/experiment?solver=local`。
地图 Key 会提供给浏览器使用，请在腾讯控制台配置对应的授权范围。

## iOS 运行

需要 Xcode 和 iOS 17 及以上。运行 `sh ios/install-tencent-map-sdk.sh` 安装腾讯 SDK。
创建 `ios/Config.local.xcconfig`，填写 `TENCENT_WEB_SERVICE_KEY = 你自己的Key`。
打开 `ios/SmartMap.xcodeproj`，选择自己的签名团队后运行。原生地图 SDK 需在腾讯控制台绑定 Bundle ID。

## 验证

```sh
node --test route-planner.test.mjs local-road-router.test.mjs ios-local-planning.test.mjs road-fence.test.mjs
```

详细功能、数据重建与覆盖范围见 [ROUTING.md](ROUTING.md)。

## 数据与第三方依赖

OpenStreetMap 数据 © OpenStreetMap 贡献者，适用 ODbL，来源说明见 ROUTING.md 和路网 manifest。
点位数据来源见 `cardududu-cameras.json`。腾讯 SDK 通过安装脚本单独获取。
公开仓库的可见性不改变第三方数据和 SDK 的许可条件。

## 微信小程序

已添加原生微信小程序，复用当前分支的本地路网及点位规划，支持前台定位引导、普通话语音提示和按需权限申请。无需启动额外服务，微信开发者工具直接导入根目录。路线规划、点位复核和语音均在小程序内完成，完整北京路网通过微信分包按需加载。配置与权限发布要求见 [小程序说明](miniprogram/README.md)。
