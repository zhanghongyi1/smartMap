// Serve the experiment and its local road tiles.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
let localKey = '';
try {
  const env = await readFile(new URL('.env.local', import.meta.url), 'utf8');
  localKey = env.match(/^TENCENT_WEB_SERVICE_KEY\s*=\s*(.*?)\s*$/m)?.[1] ?? '';
  localKey = localKey.replace(/^(["'])(.*)\1$/, '$2');
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const tencentKey = process.env.TENCENT_WEB_SERVICE_KEY ?? localKey;
const assets = new Map([
  ['/', ['route-experiment.html', 'text/html']],
  ['/experiment', ['route-experiment.html', 'text/html']],
  ['/route-experiment.html', ['route-experiment.html', 'text/html']],
  ['/route-export.mjs', ['route-export.mjs', 'text/javascript']],
  ['/route-planner.mjs', ['route-planner.mjs', 'text/javascript']],
  ['/local-road-router.mjs', ['local-road-router.mjs', 'text/javascript']],
  ['/shared/engine/frontage.js', ['shared/engine/frontage.js', 'text/javascript']],
  ['/local-road-network.json', ['local-road-network.json', 'application/json']],
  ['/local-road-tiles/manifest.json', ['local-road-tiles/manifest.json', 'application/json']],
  ['/cardududu-cameras.json', ['cardududu-cameras.json', 'application/json']],
]);
createServer(async (request, response) => {
  const pathname = request.url?.split('?')[0];
  if (request.method === 'GET' && pathname === '/map-config.json') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ tencentKey }));
    return;
  }
  const tile = /^\/local-road-tiles\/(\d+-\d+)\.json$/.exec(pathname);
  const asset = request.method === 'GET' && (assets.get(pathname) ?? (tile
    ? [`local-road-tiles/${tile[1]}.json.gz`, 'application/json', 'gzip'] : undefined));
  if (!asset) { response.writeHead(404); response.end('Not found'); return; }
  try {
    let body = await readFile(new URL(asset[0], import.meta.url));
    // The iOS JavaScriptCore loader uses CommonJS. Expose the same helper to the module worker.
    if (asset[0] === 'shared/engine/frontage.js') {
      body = `const module = {exports:{}};\n${body}\nexport default module.exports;\n`;
    }
    response.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8`, 'Cache-Control': 'no-store',
      ...(asset[2] && { 'Content-Encoding': asset[2] }) });
    response.end(body);
  } catch { response.writeHead(500); response.end('Cannot read static asset'); }
}).listen(8788, '127.0.0.1', () => console.log('Tencent routing experiment: http://127.0.0.1:8788/experiment'));
