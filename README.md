# SmartMap

本地道路规划实验，包含使用腾讯地图的 Web 页面和使用腾讯地图的 iOS 应用。本地路网覆盖北京市全境，并保留区域提取包内的边界周边道路。

## Web 运行

安装 Node.js，将 `.env.example` 复制为 `.env.local` 并填写自己的腾讯地图 Key，然后运行：

```sh
node experiment-server.mjs
```

打开 http://127.0.0.1:8788/experiment 。本地路网模式使用 `/experiment?solver=local`。
地图 Key 会提供给浏览器使用，请在腾讯控制台配置对应的授权范围。

## iOS 运行

需要 Xcode 和 iOS 17 及以上。运行 `sh ios/install-tencent-map-sdk.sh` 安装腾讯 SDK。
在本地的 `ios/Config.local.xcconfig` 配置 `TENCENT_IOS_KEY` 和 `TENCENT_WEB_SERVICE_KEY`。前者在腾讯控制台绑定应用 Bundle Identifier，后者用于地点搜索、地址解析和路线级路况查询。
打开 `ios/SmartMap.xcodeproj`，选择自己的签名团队，在 iPhone 真机运行。通过本地配置注入的 Web 服务 AK 会进入应用包，公开分发时应将 Web 服务请求改为经过自有后端。

## 验证

```sh
node --test route-planner.test.mjs local-road-router.test.mjs ios-local-planning.test.mjs road-fence.test.mjs
```

详细功能、数据重建与覆盖范围见 [ROUTING.md](ROUTING.md)。

## 数据与第三方依赖

OpenStreetMap 数据 © OpenStreetMap 贡献者，适用 ODbL，来源说明见 ROUTING.md 和路网 manifest。
点位数据来源见 `cardududu-cameras.json`。腾讯 iOS SDK 通过安装脚本单独获取。
公开仓库的可见性不改变第三方数据和 SDK 的许可条件。
