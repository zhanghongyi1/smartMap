const { toGcj02 } = require('../engine/local-road-router');
const manifest = require('./road-manifest');

function createFence({bounds, tiles, tileSize}) {
  const [west, south, east, north] = bounds;
  const cells = new Map();
  for (const tile of tiles) {
    const [x, y] = tile.split('-').map(Number);
    const left = Math.max(west, x * tileSize), right = Math.min(east, (x + 1) * tileSize);
    const bottom = Math.max(south, y * tileSize), top = Math.min(north, (y + 1) * tileSize);
    if (left >= right || bottom >= top) continue;
    cells.set(tile, {
      x, y, corners:[[left, bottom], [right, bottom], [right, top], [left, top]]
        .map(([lon, lat]) => toGcj02({lon, lat})),
    });
  }
  const edges = [];
  const neighbors = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  for (const {x, y, corners} of cells.values()) {
    neighbors.forEach(([dx, dy], index) => {
      if (!cells.has(`${x + dx}-${y + dy}`)) edges.push([corners[index], corners[(index + 1) % 4]]);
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
  let misses = 0, outside = false, wasInside = false;
  return fix => {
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
    }
    return {outside, exited};
  };
}

const roadFence = createFence(manifest);
module.exports = {createFence, monitorFence, roadFence};
