const { toGcj02 } = require('../engine/local-road-router');
const manifest = require('./road-manifest');

function createFence({bounds, tiles, tileSize}, download) {
  const [west, south, east, north] = bounds;
  const boxes = tiles.map(tile => {
    const [x, y] = tile.split('-').map(Number);
    return [Math.max(west, x * tileSize), Math.max(south, y * tileSize),
      Math.min(east, (x+1) * tileSize), Math.min(north, (y+1) * tileSize)];
  });
  if (Array.isArray(download) && download.length === 4 && download.every(Number.isFinite)) boxes.push(download);
  // Split tiles along downloaded bounds in WGS84. Only exposed edges of
  // the union are converted to GCJ-02, so internal seams never trigger exits.
  const areas = boxes.map(box => box.map(v => Math.round(v * 1e7) / 1e7));
  const axis = i => [...new Set(areas.flatMap(b => [b[i],b[i+2]]))].sort((a,b)=>a-b);
  const xs = axis(0), ys = axis(1);
  const cells = new Set(), edges = [];
  const cell = (x,y) => x+':'+y;
  for (const [w,s,e,n] of areas) {
    const right = xs.indexOf(e), top = ys.indexOf(n);
    for (let x=xs.indexOf(w); x<right; x++) {
      for (let y=ys.indexOf(s); y<top; y++) cells.add(cell(x,y));
    }
  }
  const neighbors = [[0,-1],[1,0],[0,1],[-1,0]];
  for (const key of cells) {
    const [x,y] = key.split(':').map(Number);
    const corners = [[x,y],[x+1,y],[x+1,y+1],[x,y+1]];
    neighbors.forEach(([dx,dy],i) => {
      if (cells.has(cell(x+dx,y+dy))) return;
      edges.push([corners[i],corners[(i+1)%4]].map(([a,b]) => toGcj02({lon:xs[a],lat:ys[b]})));
    });
  }
  function contains(fix) {
    const scale = 111195 * Math.cos(fix.latitude * Math.PI / 180);
    for (const [a, b] of edges) {
      const ax = (a.longitude - fix.longitude) * scale, ay = (a.latitude - fix.latitude) * 111195;
      const dx = (b.longitude - a.longitude) * scale, dy = (b.latitude - a.latitude) * 111195;
      const fraction = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
      if (Math.hypot(ax + fraction * dx, ay + fraction * dy) <= 50) return null;
    }
    let inside = false;
    for (const [a, b] of edges) {
      if ((a.latitude > fix.latitude) !== (b.latitude > fix.latitude)
          && fix.longitude < a.longitude + (b.longitude - a.longitude) * (fix.latitude - a.latitude) / (b.latitude - a.latitude)) {
        inside = !inside;
      }
    }
    return inside;
  }
  return {edges, contains};
}

function monitorFence(fence) {
  let misses = 0, outside = false, wasInside = false, lastTime = -Infinity;
  return fix => {
    if (Number.isFinite(fix.timestamp)) {
      if (fix.timestamp <= lastTime) return {outside, exited:false};
      lastTime = fix.timestamp;
    }
    let exited = false;
    if (fix.accuracy > 0 && fix.accuracy <= 35) {
      const inside = fence.contains(fix);
      misses = inside === false ? misses + 1 : 0;
      if (inside === true) {
        wasInside = true;
        outside = false;
      } else if (misses >= 2) {
        outside = true;
        exited = wasInside;
        wasInside = false;
      }
    } else misses = 0;
    return {outside, exited};
  };
}

const roadFence = createFence(manifest);
function activeFence(download) {
  return download ? createFence(manifest, download) : roadFence;
}
module.exports = {createFence, monitorFence, activeFence, roadFence};
