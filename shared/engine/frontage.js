// Frontage roads can have their own ref (e.g. S216 on G6辅路). Match their
// names to the main road's mapped name or one of its route numbers.
const frontageSuffix = /[（(]?(?:辅路|辅道)[）)]?$/;
const maxSeparation = 80;
const minAlignment = Math.cos(30 * Math.PI / 180);
const metersPerDegree = 111195;

function roadKind(name, highway) {
  if (/辅路/.test(name) || frontageSuffix.test(name)) return 'side';
  return /主路/.test(name) || highway === 'motorway' ? 'main' : 'unknown';
}

function roadStem(name) {
  const stem = name.replace(/\s+/g, '').replace(frontageSuffix, '').replace(/主路$/, '')
    .replace(/高速(?:公路)?$/, '');
  return /^(?:G6京藏|京藏|八达岭)$/.test(stem) ? 'G6' : stem;
}

// Project both ends onto the main road's axis. The common interval must
// have enough length to ignore tiny projection errors at a shared junction.
function overlaps(main, side) {
  const latGap = Math.abs(main.from.latitude - side.from.latitude) * metersPerDegree;
  if (latGap > main.meters + side.meters + maxSeparation) return false;
  const scale = metersPerDegree * Math.cos(main.from.latitude * Math.PI / 180);
  const x = (side.from.longitude - main.from.longitude) * scale;
  if (Math.abs(x) > main.meters + side.meters + maxSeparation) return false;
  const dx = (main.to.longitude - main.from.longitude) * scale;
  const dy = (main.to.latitude - main.from.latitude) * metersPerDegree;
  const length = Math.hypot(dx, dy);
  const ux = dx / length, uy = dy / length;
  const y = (side.from.latitude - main.from.latitude) * metersPerDegree;
  const sx = (side.to.longitude - side.from.longitude) * scale;
  const sy = (side.to.latitude - side.from.latitude) * metersPerDegree;
  const along = sx * ux + sy * uy;
  // Edges already follow the legal travel direction, including oneway=-1.
  if (along < minAlignment * side.meters) return false;
  const start = x * ux + y * uy;
  const low = Math.max(0, Math.min(start, start + along));
  const high = Math.min(length, Math.max(start, start + along));
  if (high - low < Math.min(2, length / 2, side.meters / 2)) return false;
  const mid = ((low + high) / 2 - start) / along;
  return Math.abs((y + mid * sy) * ux - (x + mid * sx) * uy) <= maxSeparation;
}

function forEachRestrictedFrontage(edges, isRestricted, include) {
  const byName = new Map();
  for (const edge of edges) {
    if (edge.kind !== 'side' || !edge.oneWay) continue;
    const name = roadStem(edge.name);
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(edge);
  }
  if (!byName.size) return;
  const candidates = new Map();
  for (const main of edges) {
    if (main.kind === 'side' || main.highway.endsWith('_link') || (!main.name && !main.ref)) continue;
    if (!candidates.has(main.way)) {
      const names = new Set([roadStem(main.name)]);
      if (typeof main.ref === 'string') for (const ref of main.ref.split(';')) names.add(ref.trim());
      const groups = [...names].map(name => byName.get(name)).filter(Boolean);
      candidates.set(main.way, groups);
    }
    const groups = candidates.get(main.way);
    if (!groups.length || !isRestricted(main)) continue;
    for (const sides of groups) for (const side of sides) {
      if (main.level === side.level && overlaps(main, side)) include(main, side);
    }
  }
}

module.exports = {roadKind, forEachRestrictedFrontage};
