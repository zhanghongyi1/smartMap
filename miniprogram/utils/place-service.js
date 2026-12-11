const { call } = require('./permissions');
const { uniquePlaces } = require('./place-search');
const { endpoint } = require('../place-service.config');

function createPlaceService(url = endpoint) {
  if (!url.startsWith('https://')) return null;
  async function query(operation, keyword) {
    const response = await call('request', {
      url, data:{operation, keyword}, timeout:6000,
    });
    if (response.statusCode !== 200 || !Array.isArray(response.data?.places)) {
      throw Error('腾讯地点服务暂不可用，请重试或打开地图选点。');
    }
    return uniquePlaces(response.data.places);
  }
  return {
    suggest:keyword => query('suggest', keyword),
    resolve:async keyword => (await query('resolve', keyword))[0] || null,
  };
}

module.exports = {createPlaceService};
