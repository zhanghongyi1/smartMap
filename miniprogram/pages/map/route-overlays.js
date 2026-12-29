const {previewTurns} = require('../../utils/navigation');
const {instructionFor} = require('../../utils/spoken-guidance');
const { createRouteReplay } = require('../../engine/route-planner');
const { roadFence } = require('../../utils/road-fence');

const coverageLines = fence => fence.edges.map(points => ({points, color:'#d6761b', width:3, dottedLine:true}));
const fenceLines = coverageLines(roadFence);

function previewMarkers(route) {
  const replay = createRouteReplay(route.coordinates);
  const signals = (route.trafficSignals || []).map(distance => ({distance, icon:'signal', title:'信号灯', priority:1}));
  const turns = previewTurns(route).filter(turn => turn.direction !== '直行').map(turn => ({
    distance:turn.distance, title:[instructionFor(turn), turn.roadName].filter(Boolean).join(' · '), priority:turn.roadTransition || turn.step ? 5 : 3,
    icon:turn.direction.includes('左') ? 'left' : turn.direction.includes('右') ? 'right' : turn.roadTransition ? 'junction' : 'straight',
  }));
  const junctions = (route.junctions || []).filter(item => item.connection || item.fork || item.lanes?.length)
    .map(({distance, connection, fork, name}) => ({
      distance, icon:'junction', title:[name, connection?.direction || fork || '路口'].filter(Boolean).join(' · '),
      priority:connection || fork ? 4 : 2,
    }));
  const landmarks = [];
  for (const item of [...signals, ...turns, ...junctions].sort((a, b) => a.distance - b.distance)) {
    const previous = landmarks[landmarks.length - 1];
    if (!previous || item.distance - previous.distance > 20) {
      landmarks.push(item);
      continue;
    }
    const [preferred, other] = item.priority > previous.priority ? [item, previous] : [previous, item];
    landmarks[landmarks.length - 1] = {...preferred,
      title:other.title.includes('信号灯') && !preferred.title.includes('信号灯')
        ? preferred.title + ' · 信号灯' : preferred.title,
    };
  }
  return landmarks.map(({distance, icon, title}, index) => ({
    id:1000 + index, ...replay.pointAt(distance), iconPath:`/assets/map-${icon}.png`,
    distance, callout:{content:title, display:'BYCLICK', padding:6},
    width:25, height:25, anchor:{x:0.5, y:0.5}, zIndex:2,
  }));
}

function routeMarkers(route) {
  const points = route.coordinates;
  const markerSize = {width:24, height:32, anchor:{x:0.5, y:0.97}, zIndex:3};
  return [
    ...previewMarkers(route),
    {id:1, ...points[0], ...markerSize, iconPath:'/assets/route-start.png', label:{content:'驾车起点'}},
    {id:2, ...points[points.length-1], ...markerSize, iconPath:'/assets/route-end.png', label:{content:'终点'}},
  ];
}

function routeLines(route, alternatives, coverage = fenceLines) {
  const points = route.coordinates;
  return [
    ...coverage,
    ...alternatives.filter(item => item !== route).map(item =>
      ({points:item.coordinates, color:'#9cadd3', width:4, borderColor:'#ffffff', borderWidth:1})),
    {points, color:'#36cb97', width:8, borderColor:'#ffffff', borderWidth:2, arrowLine:true},
  ];
}

// The map rotates this marker with the road. Its heading is relative to north.
function normalizeRotation(angle) {
  return ((angle % 360) + 360) % 360;
}

function vehicleMarker(position, bearing) {
  if (!position) return null;
  const arrow = Number.isFinite(bearing);
  const size = arrow ? 42 : 20;
  return {
    id:3, latitude:position.latitude, longitude:position.longitude, rotate:arrow ? normalizeRotation(bearing) : 0,
    iconPath:arrow ? '/assets/route-vehicle.png' : '/assets/route-position.png',
    width:size, height:size, anchor:{x:0.5, y:0.5}, zIndex:4,
  };
}

// Keep route signs upright while the map turns beneath the vehicle.
function uprightMarkers(markers, rotation = 0) {
  const rotate = normalizeRotation(-rotation);
  return rotate ? markers.map(marker => ({...marker, rotate})) : markers;
}

module.exports = { coverageLines, fenceLines, routeMarkers, routeLines, vehicleMarker, uprightMarkers, normalizeRotation };
