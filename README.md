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
这个文件由 Git 忽略。换电脑或重新检出工程后，需在本机恢复配置并重新构建。起点和目的地优先请求腾讯地点建议。缺少 WebService Key、请求失败或在线无结果时会查询北京离线索引，并在列表中标明本地来源。应用设置里的 iOS 地图 Key 只影响地图显示。
打开 `ios/SmartMap.xcodeproj`，选择自己的签名团队，在 iPhone 真机运行。通过本地配置注入的 Web 服务 AK 会进入应用包，公开分发时应将 Web 服务请求改为经过自有后端。

## iOS 和 smart-app 的共享逻辑

iOS 用 JavaScriptCore 执行 `shared/` 里的小程序算路、复核、定位匹配和语音决策模块。Swift 保留原生地图、定位、语音合成、收藏、导入导出和后台进度。根目录的 `local-road-router.mjs` 和 `route-planner.mjs` 继续供 Web 实验使用。修改它们不会更新手机端。

`shared/revision.txt` 记录最近一次算路同步所用的 smart-app 提交。执行 `python3 scripts/sync-smart-app.py smart-app --routing-only` 可同步算路、主辅路禁行、路线复核和路口引导模块，保留现有点位、离线索引、定位和语音适配。去掉 `--routing-only` 会一并更新其他共享模块、离线索引和点位。同步前应核对两个分支的路网清单。

iOS 和 Web 本地算路共用 `shared/engine/frontage.js`。高速公路、城市快速路、高架道路和匝道不参与连带禁行。普通道路只连带同向、同层、重叠且名称或编号匹配的单行辅路。辅路独立禁行点仍生效。详见 [主辅路规则](ROUTING.md)。

## 验证

在项目根目录运行以下命令。

```sh
node --test *.test.mjs
node scripts/verify-smart-app.mjs
zsh scripts/verify-ios.zsh
```

第二项从本地 Git 提取记录的 smart-app 提交，用小程序的分包加载测试环境逐条对比两端结果。第三项需要装有 Xcode 的 Mac，使用模拟 HTTP 响应和真实离线索引测试搜索，再用 JavaScriptCore 运行实际规划和四条路线的模拟，注入起步样本，并以 iOS 17 为目标检查 Swift 类型。腾讯在线授权、地图 SDK 链接、UI 测试、音频及锁屏实测需要在正常安装腾讯 SDK 的 Xcode 环境中另行执行。

详细功能、数据重建与覆盖范围见 [ROUTING.md](ROUTING.md)。

## 数据与第三方依赖

OpenStreetMap 数据 © OpenStreetMap 贡献者，适用 ODbL，来源说明见 ROUTING.md 和路网 manifest。
点位数据来源见 `cardududu-cameras.json`。腾讯 iOS SDK 通过安装脚本单独获取。
公开仓库的可见性不改变第三方数据和 SDK 的许可条件。
