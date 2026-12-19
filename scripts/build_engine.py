"""Generate identical routing modules for the page and the isolated WeChat worker."""
from pathlib import Path
import re
import shutil


def build_engine(root):
    out = root / 'miniprogram'
    engine = out / 'engine'
    worker = out / 'workers'
    worker.mkdir(exist_ok=True)
    for name in ['route-planner','local-road-router']:
        s=(root/f'{name}.mjs').read_text();names=re.findall(r'^export (?:async )?(?:function|class|const) (\w+)',s,re.M)
        s=s.replace("import { createPointReviewer, roadLevel } from './route-planner.mjs';","const { createPointReviewer, roadLevel } = require('./route-planner');")
        s=re.sub(r'^export ', '',s,flags=re.M)
        # Array.at is unavailable on some supported WeChat JS engines.
        s=re.sub(r'(\b\w+)\.at\(-1\)',r'\1[\1.length - 1]',s)
        (engine/f'{name}.js').write_text(s+'\nmodule.exports = { '+', '.join(names)+' };\n')

        shutil.copyfile(engine / f'{name}.js', worker / f'{name}.js')
    shutil.copyfile(out / 'utils/road-tile-codec.js', worker / 'road-tile-codec.js')


if __name__ == '__main__':
    build_engine(Path(__file__).resolve().parents[1])
