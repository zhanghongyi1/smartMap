"""Verify that regional extraction retains outer districts and routing metadata."""
import gzip
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('road_tiles', Path(__file__).with_name('build-road-tiles.py'))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class RegionalExtractionTests(unittest.TestCase):
    def test_outer_districts_signals_restrictions_and_tile_seams(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'roads.osm'
            source.write_text('''<osm version="0.6">
              <node id="1" lat="40.45" lon="115.94"><tag k="highway" v="traffic_signals"/><tag k="traffic_signals:direction" v="forward"/></node>
              <node id="2" lat="40.45" lon="115.96"><tag k="highway" v="motorway_junction"/><tag k="ref" v="3A"/></node>
              <node id="3" lat="40.46" lon="115.96"/>
              <node id="4" lat="40.14" lon="117.10"/>
              <node id="5" lat="40.15" lon="117.11"/>
              <way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="primary"/><tag k="oneway" v="yes"/></way>
              <way id="11"><nd ref="2"/><nd ref="3"/><tag k="highway" v="secondary"/></way>
              <way id="12"><nd ref="4"/><nd ref="5"/><tag k="highway" v="residential"/></way>
              <relation id="20"><member type="way" ref="10" role="from"/><member type="node" ref="2" role="via"/><member type="way" ref="11" role="to"/><tag k="type" v="restriction"/><tag k="restriction" v="no_left_turn"/></relation>
            </osm>''')
            handler = builder.RoadExtract()
            handler.apply_file(str(source), locations=True)
            output = root / 'tiles'
            handler.write(output)
            manifest = json.loads((output / 'manifest.json').read_text())
            self.assertEqual(manifest['ways'], 3)
            self.assertEqual(manifest['restrictions'], 1)
            self.assertEqual(manifest['trafficSignals']['nodes'], [[1, 'forward']])
            self.assertLessEqual(manifest['bounds'][0], 115.94)
            self.assertGreaterEqual(manifest['bounds'][2], 117.11)
            self.assertGreaterEqual(manifest['bounds'][3], 40.46)
            for longitude in (115.94, 115.96):
                key = f'{builder.tile(longitude)}-{builder.tile(40.45)}'
                elements = json.loads(gzip.decompress((output / f'{key}.json.gz').read_bytes()))['elements']
                self.assertTrue(any(e['type'] == 'way' and e['id'] == 10 for e in elements))
                self.assertTrue(any(e['type'] == 'relation' and e['id'] == 20 for e in elements))
                self.assertTrue(any(e['type'] == 'node' and e['id'] == 1 and e['tags']['highway'] == 'traffic_signals' for e in elements))
                self.assertTrue(any(e['type'] == 'node' and e['id'] == 2 and e['tags'].get('ref') == '3A' for e in elements))
            with self.assertRaises(FileExistsError):
                handler.write(output)


if __name__ == '__main__':
    unittest.main()
