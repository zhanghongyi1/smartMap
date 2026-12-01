// Keep every GCJ-02 vertex in travel order, including repeated points at joins.
export function exportCustomRoute(route, { originName, destinationName, source }) {
  return JSON.stringify({
    version: 1,
    coordinateSystem: 'GCJ-02',
    source,
    originName,
    destinationName,
    coordinates: route.coordinates.map(({ latitude, longitude }) => ({ latitude, longitude })),
  });
}
