function decodeRoadTile(data, metadata) {
  const bytes = new Uint8Array(data);
  const [tags, fallback] = JSON.parse(metadata);
  const elements = [];
  const nodeIds = [];
  const ways = [];
  let offset = 0;
  let fallbackIndex = 0;
  let id = 0, lat = 0, lon = 0, wayId = 0;

  function unsigned() {
    let value = 0;
    for (let scale = 1; offset < bytes.length && scale <= Number.MAX_SAFE_INTEGER; scale *= 128) {
      const byte = bytes[offset++];
      value += (byte & 127) * scale;
      if (byte < 128 && Number.isSafeInteger(value)) return value;
    }
    throw Error('路网瓦片整数损坏');
  }

  function delta() {
    const value = unsigned();
    return value % 2 ? -(value + 1) / 2 : value / 2;
  }

  while (offset < bytes.length) {
    const type = bytes[offset++];
    let element;
    switch (type) {
      case 0:
        id += delta();
        lat += delta();
        lon += delta();
        element = {type:'node', id, lat:lat / 10_000_000, lon:lon / 10_000_000};
        break;
      case 1: {
        wayId += delta();
        const wayTags = tags[unsigned()];
        const count = unsigned();
        const nodes = [];
        let node = 0;
        for (let i = 0; i < count; i++) {
          node += delta();
          nodes.push(node);
        }
        element = {type:'way', id:wayId, nodes, tags:wayTags};
        ways.push(element);
        break;
      }
      case 2:
        element = fallback[fallbackIndex++];
        if (!element) throw Error('路网瓦片记录损坏');
        break;
      default:
        throw Error('路网瓦片格式不受支持');
    }
    elements.push(element);
    if (element.type === 'node') nodeIds.push(element.id);
  }

  for (const way of ways) {
    way.nodes = way.nodes.map(index => nodeIds[index]);
  }
  return elements;
}

module.exports = {decodeRoadTile};
