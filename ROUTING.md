# 微信小程序路网

共享路网位于 `local-road-tiles`，覆盖北京市全境，包括城区及门头沟、房山、通州、顺义、昌平、大兴、怀柔、平谷、密云、延庆。来源为 [Geofabrik 北京区域 OpenStreetMap 提取包](https://download.geofabrik.de/asia/china/beijing.html)，按区域提取包保留全部可驾车道路，不再按六环或城八区矩形裁剪。区域提取包包含边界周边少量道路，具体范围、数据快照时间、源文件 SHA-256、道路数、转向限制和信号灯记录在 `manifest.json`。数据 © OpenStreetMap 贡献者，适用 ODbL-1.0。

重建全境路网：

```sh
python3 -m venv /tmp/smartmap-road-tools
/tmp/smartmap-road-tools/bin/pip install osmium==4.3.2
curl -fL https://download.geofabrik.de/asia/china/beijing-latest.osm.pbf -o /tmp/beijing.osm.pbf
/tmp/smartmap-road-tools/bin/python build-road-tiles.py /tmp/beijing.osm.pbf /tmp/beijing-new-tiles
```

输出目录必须尚不存在，避免混入旧分块。验证候选目录后替换 `local-road-tiles`，运行 `python3 scripts/build-miniprogram-data.py` 和 `node scripts/build-miniprogram-search.mjs`，再运行 `node --test *.test.mjs`。地图底图和地图地点搜索使用微信地图服务，经纬度输入与算路在小程序内完成。全境数据覆盖不代表所有点位都能接入公共道路，封闭道路、断路和避让复核仍按实际数据判定。

本地搜索使用按搜索代价排序的最小堆处理待探索路段，保留同代价候选的原有取舍顺序。起终点直线距离达到 20 公里时，瓦片搜索范围随行程跨度扩大，优先向行程侧方扩展以覆盖环路等高速通道，边界余量在 0.075 至 0.2 度之间；跨度越大，加载和算路时间也可能增加。基础最优路线达到 20 公里时，会尝试降低高速及高速匝道的搜索代价；只有高速里程增加，且预计耗时、里程和含接路距离的综合代价均不超过基础路线的 1.3 倍时才优先推荐。显示时间仍按实际预计耗时计算，高速不可用或绕行过大时保留基础路线。路段检查在遇到首个需避让点时结束；点位道路分类在创建索引时预计算，最终整程仍执行完整点位复核。接路半径、单行与转向限制保持原有规则。

微信小程序预览最多展示两条通过避让复核、道路走法有明显差异的路线，默认选中推荐路线，可点击第二方案切换地图、模拟与导航。先求基础最优路线并尝试长途高速偏好，再增加已走路段的探索代价，最多尝试四次；高速优先的路线排在首位，其余候选按真实预计耗时和接路距离排序，仅展示前两条；探索惩罚不计入展示时间。这是有界候选探索，不保证全图严格的第 K 短路。只找到一条合格路线时显示一条。

立交桥拓扑按 OSM 节点标识连接，平面交叉但不共享节点的桥上桥下道路不会直接连通。OSM `bridge`、`tunnel`、`layer` 标签随分块保留，但当前起终点吸附、导航匹配和点位复核主要使用二维位置及航向，未将高度或道路层级用于定位判定；重叠道路的层级仍可能匹配错误，桥上桥下点位也可能因二维距离产生误判。

“龙跃苑四区 → 联想全球总部东区”作为两条可选路线回归用例。东区使用腾讯地点查询确认的 GCJ-02 坐标 116.274666、40.047574，与原有总部通用锚点区分。起终点位于园区或小区内时，路线通过本地可驾车道路接入。

## 小程序地点索引

独立地点数据取自 [BBBike 北京提取包](https://download.bbbike.org/osm/bbbike/Beijing/Beijing.osm.pbf)，© [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，按 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。当前原文件修改日期为 2026-12-12，SHA-256 为 `f3736a7aff381a8eec5a5b1ee50f56e18a3e148f5d829fa561b0e7e78d6d5423`。覆盖范围与道路数据不同，不能保证收录全部商户或门牌。使用上面的 osmium 环境，先生成道路索引，再执行以下命令。

```sh
curl -fL https://download.bbbike.org/osm/bbbike/Beijing/Beijing.osm.pbf -o /tmp/Beijing.osm.pbf
/tmp/smartmap-road-tools/bin/python scripts/extract-search-places.py /tmp/Beijing.osm.pbf > /tmp/smartmap-places.jsonl
node scripts/build-place-index.mjs /tmp/smartmap-places.jsonl
node --test miniprogram-local.test.mjs miniprogram.test.mjs
```

提取具名节点及封闭区域。区域使用外接矩形中心作为参考坐标，入口另行索引。对同一小网格内同名地点去重后转成 GCJ-02。缺少地址时标识 200 米以内最近的具名道路节点作为参考。分包中 places.js 保存 ZIP 压缩的 JSON 数组，每行依次为名称、经度乘十万、纬度乘十万、类别、地址或附近道路提示。
