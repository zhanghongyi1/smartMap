const { call } = require('./permissions');
const { uniquePlaces } = require('./place-search');
const config = require('../place-service.config');

const tencent = 'https://apis.map.qq.com';

function createPlaceService({endpoint, miniProgramKey} = config) {
  const proxy = typeof endpoint === 'string' && endpoint.startsWith('https://');
  if (!proxy && !miniProgramKey) return null;
  async function query(operation, keyword, exact = false) {
    const suggestion = operation === 'suggest';
    const url = proxy ? endpoint : tencent + (suggestion ? '/ws/place/v1/suggestion' : '/ws/geocoder/v1/');
    const data = proxy ? {operation, keyword, ...(exact ? {exact:1} : {})} : suggestion
      ? {key:miniProgramKey, keyword, page_index:1, page_size:exact ? 20 : 8}
      : {key:miniProgramKey, address:keyword, policy:1};
    const response = await call('request', {
      url, data, timeout:6000,
    });
    const payload = response.data;
    if (response.statusCode !== 200) throw Error('腾讯地点服务暂不可用，请重试。');
    if (proxy) {
      if (!Array.isArray(payload?.places)) throw Error('腾讯地点服务返回了无效数据。');
      return exact ? payload.places : uniquePlaces(payload.places);
    }
    if (payload?.status === 347) return [];
    if (payload?.status !== 0) throw Error('腾讯地点服务暂不可用，请检查小程序 Key 和接口授权。');
    const matches = suggestion ? payload.data : [payload.result];
    const places = (Array.isArray(matches) ? matches : []).filter(Boolean).map(place => ({
      id:place.id, name:place.title || (suggestion ? '' : keyword), city:place.city, district:place.district, address:place.address || '',
      latitude:place.location?.lat, longitude:place.location?.lng, kind:'腾讯地点',
    }));
    return exact ? places : uniquePlaces(places);
  }
  return {
    async findExact(keyword) {
      const normalize = value => value.replace(/\s+/g, '');
      const matches = new Map();
      for (const p of await query('suggest', keyword, true)) {
        if (!uniquePlaces([p]).length) continue;
        if (![p.name, (p.city || '') + p.name].some(name => normalize(name) === normalize(keyword))) continue;
        matches.set(p.longitude + ',' + p.latitude, p);
      }
      return matches.size === 1 ? matches.values().next().value : null;
    },
    suggest:keyword => query('suggest', keyword),
    resolve:async keyword => (await query('resolve', keyword))[0] || null,
  };
}

module.exports = {createPlaceService};
