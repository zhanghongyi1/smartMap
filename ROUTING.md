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

本地搜索使用按预计耗时排序的最小堆处理待探索路段，保留同代价候选的原有取舍顺序。路段检查在遇到首个需避让点时结束；点位道路分类在创建索引时预计算，最终整程仍执行完整点位复核。搜索代价、接路半径、单行与转向限制、分块扩展范围均保持原有规则。

微信小程序预览最多展示两条通过避让复核、道路走法有明显差异的路线，默认选中推荐路线，可点击第二方案切换地图、模拟与导航。先求基础最优路线，再增加已走路段的探索代价，最多尝试四次，候选按真实预计耗时和接路距离排序，仅展示前两条；探索惩罚不计入展示时间。这是有界候选探索，不保证全图严格的第 K 短路。只找到一条合格路线时显示一条。

立交桥拓扑按 OSM 节点标识连接，平面交叉但不共享节点的桥上桥下道路不会直接连通。OSM `bridge`、`tunnel`、`layer` 标签随分块保留，但当前起终点吸附、导航匹配和点位复核主要使用二维位置及航向，未将高度或道路层级用于定位判定；重叠道路的层级仍可能匹配错误，桥上桥下点位也可能因二维距离产生误判。

“龙跃苑四区 → 联想全球总部东区”作为两条可选路线回归用例。东区使用腾讯地点查询确认的 GCJ-02 坐标 116.274666、40.047574，与原有总部通用锚点区分。起终点位于园区或小区内时，路线通过本地可驾车道路接入。
