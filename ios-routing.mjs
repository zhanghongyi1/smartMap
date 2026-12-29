import { matchesDeparture } from './shared/utils/matches-departure.js';
import { routeFromTileFiles, routeOnLocalRoads, maxRouteChoices } from './shared/engine/local-road-router.js';
import { verifyCameras, verifiedRoutes } from './shared/utils/route-validation.js';
import { exportCustomRoute } from './route-export.mjs';
import { createJunctionIndex } from './shared/ios-junctions.js';

function makeURL(endpoint, parameters) {
  const query = Object.entries(parameters)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');
  return `${endpoint}?${query}`;
}

function fetchTile(path, index) {
  const source = __smartMapAsset(path);
  return source == null ? { ok: false, status: 404 } : { ok: true, json: () => {
    const tile = JSON.parse(source);
    if (Array.isArray(tile.elements)) index.collect(tile.elements);
    return tile;
  }};
}

function nativeFetch(url) {
  return new Promise((resolve, reject) => {
    __smartMapRequest(url, (status, body, error) => {
      if (error) {
        const failure = new Error(error === 'timeout' ? '腾讯地图请求超时。' : '腾讯地图请求失败。');
        if (error === 'timeout') failure.name = 'TimeoutError';
        reject(failure);
        return;
      }
      resolve({ ok: status >= 200 && status < 300, json: () => JSON.parse(body) });
    });
  });
}

function coordinateInput(name) {
  const parts = name.split(/[,，]/).map(part => part.trim());
  if (parts.length === 2 && parts.every(part => part && Number.isFinite(Number(part)))) {
    const [longitude, latitude] = parts.map(Number);
    if (Math.abs(longitude) <= 180 && Math.abs(latitude) <= 85) return { longitude, latitude };
    throw Error('请输入有效的 GCJ-02 经度、纬度。');
  }
}

// Preserve the original experiment's named endpoint anchors. A fresh geocoder
// result can move a compound's pin to another road and change its approach.
const localPlaces = new Map([
  ['窦店服务区', { longitude: 116.08072369518449, latitude: 39.62902784473903 }],
  ['联想全球总部', { longitude: 116.272825, latitude: 40.047479 }],
  ['联想全球总部东区', { longitude: 116.274666, latitude: 40.047574 }],
  ['龙跃苑四区', { longitude: 116.347597, latitude: 40.073371 }],
  ['龙跃苑三区', { longitude: 116.352470, latitude: 40.073428 }],
]);

async function resolvePlace(name, key) {
  const coordinate = coordinateInput(name);
  if (coordinate) return coordinate;
  const local = localPlaces.get(name.replace(/^北京市?/, ''));
  if (local) return { ...local };
  if (!key) throw Error('本地未找到唯一匹配地点，请选择搜索结果或输入 GCJ-02 经纬度。');
  const url = makeURL('https://apis.map.qq.com/ws/geocoder/v1/', { address: name, policy: 1, key });
  const response = await nativeFetch(url);
  if (!response.ok) throw Error('腾讯地址解析服务暂不可用。');
  const data = await response.json();
  const point = data.result?.location;
  if (data.status !== 0 || !point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)
      || Math.abs(point.lat) > 85 || Math.abs(point.lng) > 180) {
    throw Error(`未能解析「${name}」，请补全城市和地址或检查腾讯 Key 权限。`);
  }
  return { latitude: point.lat, longitude: point.lng };
}

async function findExactPlace(name, key) {
  if (!key || coordinateInput(name)) return null;
  const normalize = text => text.replace(/\s+/g, '');
  const keyword = normalize(name);
  try {
    const url = makeURL('https://apis.map.qq.com/ws/place/v1/suggestion', {
      keyword: name, key, page_index: 1, page_size: 20,
    });
    const response = await nativeFetch(url);
    if (!response.ok) return null;
    const result = await response.json();
    if (result.status !== 0 || !Array.isArray(result.data)) return null;
    const exact = new Map();
    for (const { title, city, location } of result.data) {
      if (typeof title !== 'string' || ![title, city ? city + title : title].some(value => normalize(value) === keyword)) continue;
      if (!Number.isFinite(location?.lat) || !Number.isFinite(location?.lng)
          || Math.abs(location.lat) > 85 || Math.abs(location.lng) > 180) continue;
      exact.set(location.lng + ',' + location.lat, { latitude: location.lat, longitude: location.lng });
    }
    return exact.size === 1 ? exact.values().next().value : null;
  } catch {
    return null;
  }
}

async function localRoute(cameras, origin, destination, originHeading, edgeWeights, review) {
  const options = { originHeading, alternativeCount: maxRouteChoices, edgeWeights };
  const index = createJunctionIndex();
  const source = __smartMapAsset('./downloaded-road-network.json');
  let updated;
  if (source != null) {
    try {
      const { bounds: [west, south, east, north], elements } = JSON.parse(source);
      const inset = .008;
      const within = ({ longitude, latitude }) => longitude >= west + inset && longitude <= east - inset
        && latitude >= south + inset && latitude <= north - inset;
      if ([origin, destination].every(within)) {
        updated = routeOnLocalRoads(elements, cameras, origin, destination, { ...options, snapLimitMeters: 240 });
        if (updated.route && !updated.blockers.length && verifiedRoutes(updated, review).length) {
          index.collect(elements);
          return {...updated, guide:index.steps};
        }
      }
    } catch { /* An incomplete download must not disable the bundled network. */ }
  }
  const bundled = await routeFromTileFiles(cameras, origin, destination, { ...options, fetchTile:path=>fetchTile(path,index) });
  return updated && !updated.route && bundled.reason === 'OUTSIDE_LOCAL_COVERAGE' ? updated : {...bundled,guide:index.steps};
}

export async function resolveEndpointsForIOS(input, key) {
  const originName = typeof input?.origin === 'string' ? input.origin.trim() : '';
  const destinationName = typeof input?.destination === 'string' ? input.destination.trim() : '';
  if (!originName || !destinationName || originName.length > 200 || destinationName.length > 200) {
    throw Error('请填写有效的起点和终点。');
  }
  const [origin, destination] = await Promise.all([
    resolvePlace(localPlaces.has(input.originLabel?.replace(/^北京市?/, '')) ? input.originLabel : originName, key),
    resolvePlace(localPlaces.has(input.destinationLabel?.replace(/^北京市?/, '')) ? input.destinationLabel : destinationName, key),
  ]);
  if (origin.latitude === destination.latitude && origin.longitude === destination.longitude) {
    throw Error('起点和终点不能相同。');
  }
  return { origin, destination, originName:input.originLabel ?? originName, destinationName:input.destinationLabel ?? destinationName };
}

export async function planForIOS(input, key) {
  let { origin, destination, originName, destinationName } = await resolveEndpointsForIOS(input, key);
  const source = __smartMapAsset('./cardududu-cameras.json');
  if (source == null) throw Error('点位数据未打包。');
  const cameraData = JSON.parse(source).cameras;
  if (!Array.isArray(cameraData)) throw Error('点位数据格式无效，无法进行避让复核。');
  const review = verifyCameras(cameraData);
  const motion = input.originMotion;
  const validMotion = Number.isFinite(motion?.heading) && motion.heading >= 0 && motion.heading < 360
    && Number.isFinite(motion?.speed) && motion.speed >= 1.39
    && Number.isFinite(motion?.accuracy) && motion.accuracy > 0 && motion.accuracy <= 30;
  const originHeading = validMotion ? motion.heading : undefined;
  let result = await localRoute(cameraData, origin, destination, originHeading, input.edgeWeights, review);
  if (result.reason === 'ENDPOINT_NOT_ON_ROAD') {
    const [start, end] = await Promise.all([
      result.originNeedsRoad ? findExactPlace(originName, key) : null,
      result.destinationNeedsRoad ? findExactPlace(destinationName, key) : null,
    ]);
    const equal = (a, b) => a.latitude === b.latitude && a.longitude === b.longitude;
    const correctedOrigin = start ?? origin, correctedDestination = end ?? destination;
    if (!equal(correctedOrigin, correctedDestination) && (!equal(correctedOrigin, origin) || !equal(correctedDestination, destination))) {
      const corrected = await localRoute(cameraData, correctedOrigin, correctedDestination, originHeading, input.edgeWeights, review);
      if (corrected.route && !corrected.blockers.length) {
        result = corrected;
        origin = correctedOrigin;
        destination = correctedDestination;
      }
    }
  }
  if (!result.route || result.blockers.length) {
    const unreachable = [[result.originNeedsRoad, '起点', result.originGapMeters],
      [result.destinationNeedsRoad, '终点', result.destinationGapMeters]]
      .filter(([needed]) => needed).map(([, name, gap]) =>
        Number.isFinite(gap) ? `${name}距本地可接入道路约 ${Math.round(gap)} 米` : `${name}附近缺少可接入道路`);
    throw Error(result.reason === 'OUTSIDE_LOCAL_COVERAGE' ? '已解析起终点，但当前本地路网未覆盖全程。可在设置中下载起终点周边路网后重试。'
      : result.reason === 'ENDPOINT_NOT_ON_ROAD' ? `${unreachable.join('，')}。请在腾讯地点列表选择停车场入口或临街地点。`
      : '未找到通过点位复核的本地路线。');
  }
  const alternatives = verifiedRoutes(result, review).map(({coordinates, reviewPoints, bindings, ...metadata}) => ({
    ...metadata,
    guidanceSteps: result.guide({...metadata,coordinates}),
    route: JSON.parse(exportCustomRoute({coordinates}, {originName, destinationName, source:'local'})),
    originCoordinate: origin, destinationCoordinate: destination,
    points: reviewPoints, blockerCount: 0, needsReview: false,
  }));
  if (!alternatives.length) throw Error('没有通过避让复核的可用路线。');
  if (motion?.confirmDeparture && validMotion &&
      !matchesDeparture(alternatives[0].route, {...origin,accuracy:motion.accuracy}, originHeading)) {
    throw Error('正在确认出发道路，请继续等待可靠定位。');
  }
  return { ...alternatives[0], alternatives };
}
