const {call} = require('./permissions');

const providers = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.nextgis.com/api/interpreter',
];
const cachePath = () => wx.env.USER_DATA_PATH + '/downloaded-road-network.json';

function roadBounds(a, b) {
  const west = Math.min(a.longitude,b.longitude) - .018;
  const south = Math.min(a.latitude,b.latitude) - .018;
  const east = Math.max(a.longitude,b.longitude) + .018;
  const north = Math.max(a.latitude,b.latitude) + .018;
  const bounds = [west,south,east,north];
  if (!bounds.every(Number.isFinite) || west < -180 || east > 180 || south < -85 || north > 85
      || east-west > .18 || north-south > .18) throw Error('更新区域过大，请选择距离更近的起终点。');
  return bounds;
}

function validateNetwork(network) {
  const {bounds,elements,remark} = network;
  if (remark != null || !Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || !Array.isArray(elements)) throw Error('路网数据不完整');
  const nodes = new Set(), roads = [];
  for (const item of elements) {
    if (!Number.isSafeInteger(item?.id)) throw Error('路网编号无效');
    if (item.type === 'node') {
      if (!Number.isFinite(item.lon) || !Number.isFinite(item.lat)
          || Math.abs(item.lon)>180 || Math.abs(item.lat)>90) throw Error('路网坐标无效');
      nodes.add(item.id);
    } else if (item.type === 'way' && item.tags?.highway) roads.push(item);
    else if (item.type === 'relation' && !Array.isArray(item.members)) throw Error('路网关系无效');
  }
  if (!roads.length || roads.some(way => !Array.isArray(way.nodes) || way.nodes.length < 2
      || !way.nodes.every(id => nodes.has(id)))) throw Error('路网缺少道路或节点');
  return roads.length;
}

function readNetwork(origin, destination) {
  try {
    const fs = wx.getFileSystemManager();
    if (!fs.readFileSync) return null;
    const network = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    const [w,s,e,n] = network.bounds;
    if (![origin,destination].every(p => p.longitude >= w+.008 && p.longitude <= e-.008
        && p.latitude >= s+.008 && p.latitude <= n-.008)) return null;
    validateNetwork(network);
    return network.elements;
  } catch (_) { return null; }
}

async function updateRoads(bounds) {
  const [w,s,e,n] = bounds;
  const bbox = [s,w,n,e].map(v => v.toFixed(6)).join(',');
  const query = `[out:json][timeout:40];
way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"](${bbox})->.roads;
rel(bw.roads)["type"~"^restriction"]->.restrictions;
(.roads; .restrictions;); (._; >>;); out body qt;`;
  let payload, count;
  for (const url of providers) {
    try {
      const response = await call('request',{url, data:{data:query}, timeout:55000, responseType:'text', dataType:'text'});
      if (response.statusCode !== 200 || typeof response.data !== 'string' || response.data.length > 30000000) continue;
      const {remark,elements} = JSON.parse(response.data);
      count = validateNetwork({bounds,remark,elements});
      payload = JSON.stringify({bounds,elements});
      if (payload.length <= 30000000) break;
      payload = null;
    } catch (_) { /* Try the second provider without touching the current cache. */ }
  }
  if (!payload) throw Error('路网下载失败或数据不完整，请检查网络、合法域名或缩小范围。');
  const fs = wx.getFileSystemManager();
  const path = cachePath(), temp = path + '.tmp';
  try {
    fs.writeFileSync(temp,payload,'utf8');
    fs.renameSync(temp,path);
  } catch (_) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw Error('路网保存失败，已保留原数据，请检查存储空间。');
  }
  return count;
}

module.exports = {roadBounds, readNetwork, updateRoads};
