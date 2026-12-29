// The record, node ID and coordinate streams are compressed together in the zip.
function reader(bytes, start, end) {
  let offset = start;
  function unsigned() {
    let value = 0;
    for (let scale = 1; offset < end && scale <= Number.MAX_SAFE_INTEGER; scale *= 128) {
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
  return {unsigned, delta, done:() => offset === end};
}

function decodeRoadTile(data, metadata) {
  const bytes = new Uint8Array(data);
  const [tags, fallback, recordSize, idSize] = JSON.parse(metadata);
  if (!Number.isSafeInteger(recordSize) || !Number.isSafeInteger(idSize) ||
      recordSize < 0 || idSize < 0 || recordSize + idSize > bytes.length) throw Error('路网瓦片长度无效');
  const records = reader(bytes, 0, recordSize);
  const ids = reader(bytes, recordSize, recordSize + idSize);
  const positions = reader(bytes, recordSize + idSize, bytes.length);
  const elements = [], nodeIds = [], ways = [];
  let fallbackIndex = 0;
  let id = 0, lat = 0, lon = 0, wayId = 0;
  function readTags() {
    const entry = tags[records.unsigned()];
    if (!entry) throw Error('路网瓦片属性损坏');
    return entry;
  }
  while (!records.done()) {
    const type = records.unsigned();
    let element;
    switch (type) {
      case 0:
      case 3:
        id += ids.delta();
        lat += positions.delta();
        lon += positions.delta();
        element = {type:'node', id, lat:lat / 10_000_000, lon:lon / 10_000_000};
        if (type === 3) element.tags = readTags();
        break;
      case 1:
      case 4: {
        wayId += records.delta();
        const wayTags = readTags();
        const extra = type === 4 ? readTags() : {};
        const count = records.unsigned();
        const nodes = [];
        let node = 0;
        for (let i = 0; i < count; i++) {
          node += records.delta();
          nodes.push(node);
        }
        element = {type:'way', id:wayId, nodes, tags:wayTags, ...extra};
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
  if (!ids.done() || !positions.done() || fallbackIndex !== fallback.length) throw Error('路网瓦片记录不完整');
  for (const way of ways) {
    way.nodes = way.nodes.map(index => {
      if (nodeIds[index] === undefined) throw Error('路网瓦片节点缺失');
      return nodeIds[index];
    });
  }
  return elements;
}

module.exports = {decodeRoadTile};
