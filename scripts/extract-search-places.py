"""Extract named places from an OSM PBF as JSON lines for build-miniprogram-search.mjs."""
import json
import re
import sys
import osmium


class Places(osmium.SimpleHandler):
    def node(self, node):
        self.emit(node.tags, lambda: (node.location.lon, node.location.lat))

    def way(self, way):
        if not way.is_closed() or way.tags.get('highway'):
            return

        def center():
            points = [(p.lon, p.lat) for p in way.nodes if p.location.valid()]
            if not points:
                return None
            x, y = zip(*points)
            return (min(x)+max(x))/2, (min(y)+max(y))/2

        self.emit(way.tags, center)

    def emit(self, tags, location):
        name = tags.get('name:zh') or tags.get('name') or ''
        street = tags.get('addr:street', '')
        number = tags.get('addr:housenumber', '')
        if not name and street and number:
            name = street + number
        if not name or len(name) > 70 or not re.search('[一-鿿a-zA-Z]', name):
            return
        amenity = tags.get('amenity')
        if tags.get('entrance') or tags.get('barrier') == 'gate':
            kind = '入口'
        elif amenity in ('parking','parking_entrance'):
            kind = '停车场'
        elif tags.get('railway') in ('station','subway_entrance','halt') or amenity == 'bus_station':
            kind = '车站'
        elif tags.get('highway') == 'bus_stop' or tags.get('public_transport') == 'platform':
            kind = '公交站'
        elif tags.get('highway') or tags.get('waterway') or tags.get('power'):
            return
        elif amenity in ('school','university','college','kindergarten'):
            kind = '学校'
        elif amenity in ('hospital','clinic','pharmacy','doctors') or tags.get('healthcare'):
            kind = '医疗'
        elif tags.get('landuse') == 'residential' or tags.get('place') in ('neighbourhood','quarter'):
            kind = '住宅区'
        elif tags.get('shop'):
            kind = '商店'
        elif tags.get('office'):
            kind = '办公'
        elif tags.get('tourism') or tags.get('leisure') or tags.get('historic'):
            kind = '休闲旅游'
        elif amenity in ('restaurant','cafe','fast_food','bar'):
            kind = '餐饮'
        elif tags.get('building'):
            kind = '建筑'
        elif amenity or tags.get('place') or tags.get('landuse') or tags.get('public_transport'):
            kind = '地点'
        elif street and number:
            kind = '门牌'
        else:
            return
        coords = location()
        if not coords or not 115 <= coords[0] <= 118 or not 39 <= coords[1] <= 42:
            return
        address = tags.get('addr:full') or ''.join(dict.fromkeys(filter(None, [
            tags.get('addr:district'), tags.get('addr:suburb'), street, number if street else ''
        ])))
        print(json.dumps([name.strip(), *coords, kind, address], ensure_ascii=False))


Places().apply_file(sys.argv[1], locations=True, idx='flex_mem')
