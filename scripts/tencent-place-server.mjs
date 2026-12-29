import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

function placeFromTencent(place, fallbackName = '') {
  const name = place.title?.trim() || fallbackName;
  const {lat:latitude, lng:longitude} = place.location || {};
  if (!name || !Number.isFinite(latitude) || Math.abs(latitude) > 85
      || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
  return {
    id:place.id, city:place.city, district:place.district, name, latitude, longitude,
    address:place.address || place.title || '',
    kind:'腾讯地点',
  };
}

export function createPlacesHandler(key, fetchTencent = fetch) {
  if (!key) throw Error('Set TENCENT_WEB_SERVICE_KEY on the server.');
  return async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store'});
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url, 'http://localhost');
    if (request.method !== 'GET' || url.pathname !== '/places') return reply(404, {});
    const keyword = url.searchParams.get('keyword')?.trim();
    const operation = url.searchParams.get('operation');
    if (!keyword || keyword.length > 200 || !['suggest', 'resolve'].includes(operation)) {
      return reply(400, {error:'Invalid search request'});
    }
    const suggestion = operation === 'suggest';
    const limit = url.searchParams.get('exact') === '1' ? 20 : 8;
    const target = new URL(suggestion ? '/ws/place/v1/suggestion' : '/ws/geocoder/v1/', 'https://apis.map.qq.com');
    target.search = new URLSearchParams(suggestion
      ? {key, keyword, page_index:'1', page_size:String(limit)}
      : {key, address:keyword, policy:'1'});
    try {
      const result = await fetchTencent(target, {signal:AbortSignal.timeout(5000)});
      if (!result.ok) return reply(502, {error:'Place service unavailable'});
      const data = await result.json();
      if (data.status === 347) return reply(200, {places:[]});
      if (data.status !== 0) return reply(502, {error:'Place service unavailable'});
      const matches = suggestion ? data.data : [data.result];
      const places = Array.isArray(matches)
        ? matches.filter(Boolean).map(place => placeFromTencent(place, suggestion ? '' : keyword)).filter(Boolean) : [];
      return reply(200, {places:places.slice(0, limit)});
    } catch (_) {
      return reply(502, {error:'Place service unavailable'});
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const server = createServer(createPlacesHandler(process.env.TENCENT_WEB_SERVICE_KEY));
  server.listen(Number(process.env.SMARTMAP_PLACES_PORT || 8790), '127.0.0.1');
}
