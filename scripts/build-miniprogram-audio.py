"""Generate bundled Mandarin cues on macOS; never request microphone permission."""
from pathlib import Path
import subprocess, tempfile
out=Path(__file__).resolve().parents[1]/'miniprogram/audio'
out.mkdir(exist_ok=True)
phrases={'start':'路线引导已开启，请注意道路实际情况。','offroute':'已偏离规划路线，请留意道路情况。',
         'arrived':'已到达路线终点，请核对目的地入口。','outside':'已驶出本地路网覆盖范围。',
         'reroute':'已偏航，正在从当前位置重新规划避让路线。'}
actions={'left':'左转','right':'右转','uturn':'掉头','keep-left':'靠左行驶','keep-right':'靠右行驶',
         'fork-left':'走左侧分岔','fork-right':'走右侧分岔','fork-middle':'走中间分岔',
         'right-lane':'走右转专用道','roundabout':'进入环岛','ramp':'驶入匝道',
         'main-road':'驶入主路','side-road':'驶入辅路'}
for name, action in actions.items():
    phrases[name]=f'请准备{action}。'
    phrases[f'now-{name}']=f'现在{action}。'
with tempfile.TemporaryDirectory() as tmp:
    for name,text in phrases.items():
        source=Path(tmp)/f'{name}.aiff'
        audio=Path(tmp)/f'{name}.m4a'
        subprocess.run(['say','-v','Tingting','-o',str(source),text],check=True)
        subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(source),'-map_metadata','-1','-ac','1','-ar','12000','-c:a','aac','-b:a','13k',str(audio)],check=True)
        duration=subprocess.check_output(['ffprobe','-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',str(audio)],text=True).strip()
        if not duration or duration=='N/A' or float(duration)<0.3:
            raise RuntimeError(f'{name}: empty speech output; run outside the sandbox to access the system speech service')
    for name in phrases:
        (out/f'{name}.m4a').write_bytes((Path(tmp)/f'{name}.m4a').read_bytes())
