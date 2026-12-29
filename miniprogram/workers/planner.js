const {maxRouteChoices, routeFromTileFiles, routeOnLocalRoads} = require('./local-road-router.js');
const {decodeRoadTile} = require('./road-tile-codec.js');

// Strings also work on runtimes that do not transfer ArrayBuffers to workers.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const values = new Int16Array(128).fill(-1);
for (let i=0; i<alphabet.length; i++) values[alphabet.charCodeAt(i)] = i;
function unpack(text) {
  const size = text.length * 3 / 4 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0);
  const bytes = new Uint8Array(size);
  let bits = 0, buffer = 0, index = 0;
  for (let i=0; i<text.length && text[i] !== '='; i++) {
    const value = values[text.charCodeAt(i)];
    if (!(value >= 0)) throw Error('路网编码无效');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = buffer >> bits;
    }
  }
  if (index !== size) throw Error('路网瓦片不完整');
  return bytes.buffer;
}

const waiting = new Map();
const cache = {};
function tile(path) {
  return new Promise(resolve => {
    waiting.set(path,resolve);
    worker.postMessage({type:'tile',path});
  });
}

async function solve({origin,destination,cameras,manifest,elements,originHeading,edgeWeights}) {
  let previous;
  const options = {alternativeCount:maxRouteChoices, originHeading, edgeWeights, onProgress(progress) {
    if (progress.stage === 'search' || progress.stage === 'snap' || previous === progress.stage) return;
    previous = progress.stage;
    worker.postMessage({type:'progress',progress});
  }};
  if (elements) return routeOnLocalRoads(elements,cameras,origin,destination,{...options,snapLimitMeters:240});
  return routeFromTileFiles(cameras,origin,destination,{...options,cache,fetchTile:async path => {
    if (path === './local-road-tiles/manifest.json') return {ok:true,json:async()=>manifest};
    const {binary,metadata} = await tile(path);
    return {ok:true,json:async()=>({elements:decodeRoadTile(unpack(binary),metadata)})};
  }});
}

worker.onMessage(message => {
  if (message.type === 'tile') {
    const resolve = waiting.get(message.path);
    waiting.delete(message.path);
    resolve(message);
    return;
  }
  solve(message).then(result => worker.postMessage({type:'result',result}))
    .catch(error => worker.postMessage({type:'error',message:error.message}));
});
worker.postMessage({type:'ready'});
