# 北京全境离线路网

本次更新使用 [Geofabrik 北京 OSM 提取包](https://download.geofabrik.de/asia/china/beijing.html) 和 [Overture Transportation](https://docs.overturemaps.org/guides/transportation/)。数据归属为 © OpenStreetMap 贡献者、Overture Maps Foundation。路网数据遵循 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)。另见 [OSM 版权说明](https://www.openstreetmap.org/copyright) 和 [Overture 署名说明](https://docs.overturemaps.org/attribution/)。

## 本次快照

- OSM 时间为 2026-12-27 21:21:36 UTC。包含原算路引擎支持的行车道路类型，覆盖整个提取包。使用 WGS84 存储，搜索索引沿用 GCJ-02。
- Overture 版本为 2026-12-16.0，下载窗口略大于北京路网。窗口内的 499,241 条 road 记录包含非机动车道路和边界外道路。该区域的来源仍为 OSM，不能按条数相加。
- 两个来源有 164,332 条道路的 OSM ID 和版本一致。跳过 1,354 条版本变化道路的 Overture 属性，保留新版 OSM。其他未匹配道路同样保留。
- 对道路关系复核成员、方向、关系版本、路网编号和有效区间。4,446 条道路有 Overture 交叉验证，其中 151 条补入国内道路编号。另从新版 OSM 关系补入 201 个国内编号、71 个亚洲公路编号。共享路段有多个编号时保留关系，避免指定错误的主编号。
- 15 处路宽来自估算值，保留 est_width 和 overture.estimatedWidthMeters。不能据此判断车辆限宽。禁止用相邻车道、平行辅路或其他层的属性补空。
- 保留行车道路所引用节点的全部原始标签。仅把明确的单向出口节点标牌传给唯一驶出匝道。高速及快速路的 5,502 条连接路中，863 条带 junction:ref，764 条带 destination，7 条带 turn:lanes。数字按道路段统计，同一出口可能包含多段。没有可靠依据时不推断车道转向或限速。
- 继续应用软件园北街既有修正 aa2e6f4。若节点序列、方向、转向限制或所在分片发生冲突，构建会停止，需核实再更新修正。
- 共有 834 个分片，和 iOS 提交 `b3e6e9c` 的路网一致。分包以节点编号、坐标和道路记录三个数据流压缩。标签和附加属性按分片去重，解包后保留原始对象、顺序和精度。

## 重建及验收

在仓库根目录执行。需要 Python、curl 和 Node.js。下面使用本次快照版本。更新版本时需要同步核对许可、校验值和修正点位。单独运行 `build-road-tiles.py` 仅生成基础 OSM 数据。

```sh
set -eu
work=$(mktemp -d)
python3 -m venv "$work/venv"
. "$work/venv/bin/activate"
python3 -m pip install osmium==4.4.0 pyarrow==25.0.1
curl -fL --retry 3 https://download.geofabrik.de/asia/china/beijing/beijing-261227.osm.pbf -o "$work/beijing.osm.pbf"
echo "7792908b0751b7db6ba0f1774a8c800a20a0633236ffcae6309e0d45d87e550a  $work/beijing.osm.pbf" | shasum -a 256 -c -
python3 -B scripts/fetch_beijing_segments.py "$work/segments.parquet" --release 2026-12-16.0
python3 -B scripts/build_beijing.py "$work/beijing.osm.pbf" "$work/segments.parquet" "$work/tiles"
python3 -B scripts/check_beijing.py "$work/tiles"
SMARTMAP_TILES_DIR="$work/tiles" node --test beijing-coverage.test.mjs
```

确认工作树干净并核对候选数据后，先保留旧路网，再替换目录。只覆盖同名分片会留下过期文件。

```sh
mv local-road-tiles "$work/tiles-before"
cp -R "$work/tiles" local-road-tiles
python3 -B scripts/build-miniprogram-data.py
node scripts/build-miniprogram-search.mjs
python3 -B scripts/check_beijing.py local-road-tiles "$work/tiles"
python3 -B build-road-tiles.test.py
python3 -B scripts/test_beijing.py
node --test *.test.mjs
```

分包测试逐片比较解码后的道路、节点和路口标牌，检查主包、各分包及整体大小。路口指引在路线复核通过后生成，不修改通行方向、费用或路线排序。
