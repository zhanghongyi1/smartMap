"""Build smartMap's local Mandarin instruction pack with the project's macOS toolchain."""
import argparse
import collections
import gzip
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'miniprogram/guide-voice'
LIMIT = 830000
ACTIONS = {
    'left':'左转', 'right':'右转', 'uturn':'掉头', 'keep-left':'靠左行驶', 'keep-right':'靠右行驶',
    'fork-left':'走左侧分岔', 'fork-right':'走右侧分岔', 'fork-middle':'走中间分岔',
    'through':'在分岔口直行', 'stay-side':'保持在辅路行驶', 'right-lane':'走右转专用道',
    'roundabout':'进入环岛', 'roundabout-exit':'驶出环岛', 'ramp':'驶入匝道', 'main-road':'汇入主路', 'side-road':'驶入辅路',
}
DISTANCES = {30:'三十米', 40:'四十米', 50:'五十米', 60:'六十米', 80:'八十米', 100:'一百米', 120:'一百二十米', 150:'一百五十米',
             200:'两百米', 250:'两百五十米', 300:'三百米', 400:'四百米', 500:'五百米',
             600:'六百米', 800:'八百米', 1000:'一公里'}
PHRASES = {
    **{'do-'+k:v for k,v in ACTIONS.items()},
    **{'at-'+str(k):'前方约'+v for k,v in DISTANCES.items()},
    **{'then-'+str(k):'随后约'+v for k,v in DISTANCES.items() if k <= 120},
    **{'lane-'+str(i):'建议走左起第'+v+'车道' for i,v in enumerate('一二三四五六七八',1)},
    'do-congestion':'前方路段拥堵', 'do-near-end':'请留意目的地入口',
    'next-junction':'下个路口', 'pass-straight':'前方路口直行',
    'after-turn':'转弯后，下个路口', 'change-lane':'请提前安全变道',
    'ahead':'前方', 'second-signal':'在第二个红绿灯路口',
    'signal':'在红绿灯路口', 'two-left':'建议走左侧两条车道', 'two-right':'建议走右侧两条车道',
}

def road_names(preferred):
    counts = collections.Counter()
    seen = set()
    for f in sorted((ROOT / 'local-road-tiles').glob('*.json.gz')):
        with gzip.open(f, 'rt', encoding='utf-8') as data:
            for way in json.load(data)['elements']:
                if way['type'] != 'way' or way['id'] in seen:
                    continue
                seen.add(way['id'])
                name = way.get('tags',{}).get('name','')
                if re.fullmatch(r'[一-鿿]{2,9}(?:路|街|道|桥|巷|高速|环|胡同)',name):
                    counts[name] += 1
    # Rank by road frequency after any explicitly requested names.
    names = [n.strip() for n in preferred if re.fullmatch(r'[一-鿿A-Za-z0-9]{2,14}',n.strip())]
    names.extend(n for n,_ in counts.most_common())
    return list(dict.fromkeys(names))

def render(text, path):
    source = path.with_suffix('.aiff')
    subprocess.run(['say','-v','Tingting','-r','205','-o',str(source),text],check=True)
    if source.stat().st_size <= 4096:
        raise RuntimeError('系统语音为空，请在 Mac 终端确认已安装普通话 Tingting 语音。')
    subprocess.run(['ffmpeg','-v','error','-y','-i',str(source),'-map_metadata','-1',
                    '-af','silenceremove=start_periods=1:start_threshold=-55dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-55dB:start_silence=0.07,areverse',
                    '-ac','1','-ar','16000','-c:a','aac','-b:a','22k',str(path)],check=True)
    value = subprocess.check_output(['ffprobe','-v','error','-show_entries','format=duration',
        '-of','default=noprint_wrappers=1:nokey=1',str(path)],text=True)
    seconds = float(value.strip())
    if not math.isfinite(seconds) or seconds < 0.18:
        raise RuntimeError('语音无效 '+text)
    source.unlink()
    return round(seconds,3)

def build(folder, names, synth=render):
    manifest = {'seconds':{}, 'roads':{}}
    def export():
        return ('module.exports = '+json.dumps(manifest,ensure_ascii=False,separators=(',',':'))+';\n').encode()
    size = 0
    def add(key, text):
        nonlocal size
        file = folder / (key+'.m4a')
        manifest['seconds'][key] = synth(text, file)
        size += file.stat().st_size
        if size+len(export()) > LIMIT:
            del manifest['seconds'][key]
            file.unlink()
            return False
        return True
    for key,text in PHRASES.items():
        if not add(key,text):
            raise RuntimeError('基础播报超出语音包预算')
    print('已生成距离、转向、车道和路口提示。正在生成路名…', flush=True)
    for index,name in enumerate(names):
        key = 'road-'+str(index)
        manifest['roads'][name] = key
        if not add(key,'进入'+name):
            del manifest['roads'][name]
            break
        if (index+1)%25 == 0:
            print('已生成',index+1,'条路名',flush=True)
    (folder/'index.js').write_bytes(export())
    print('普通话引导包已生成，包含',len(PHRASES),'条提示和',len(manifest['roads']),'条路名。')
    return manifest

def install(destination, preferred):
    for tool in ('say','ffmpeg','ffprobe'):
        if not shutil.which(tool):
            raise RuntimeError('缺少命令 '+tool)
    destination.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        folder = Path(tmp)/'pack'
        folder.mkdir()
        build(folder, road_names(preferred))
        backup = Path(tmp)/'old'
        if destination.exists():
            if any(f.name!='index.js' and not re.fullmatch(r'[a-z0-9-]+\.m4a',f.name) for f in destination.iterdir()):
                raise RuntimeError('语音目录中有未识别文件，已停止替换。')
            destination.rename(backup)
        try:
            folder.rename(destination)
        except BaseException:
            if backup.exists():
                backup.rename(destination)
            raise

if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--road',action='append',default=[],help='优先收录的道路名，可重复')
    args=parser.parse_args()
    install(OUT,args.road)
