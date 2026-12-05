"""Generate bundled Mandarin cues on macOS; never request microphone permission."""
from pathlib import Path
import subprocess, tempfile
out=Path(__file__).resolve().parents[1]/'miniprogram/audio'
out.mkdir(exist_ok=True)
phrases={'start':'路线引导已开启，请注意道路实际情况。','left':'前方一百米内左转。','right':'前方一百米内右转。','uturn':'前方一百米内掉头。','offroute':'已偏离规划路线，请在方便时重新规划。','arrived':'已到达路线终点，请核对目的地入口。'}
with tempfile.TemporaryDirectory() as tmp:
    for name,text in phrases.items():
        source=Path(tmp)/f'{name}.aiff'
        subprocess.run(['say','-v','Tingting','-o',str(source),text],check=True)
        subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(source),'-c:a','aac','-b:a','64k',str(out/f'{name}.m4a')],check=True)
        duration=subprocess.check_output(['ffprobe','-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',str(out/f'{name}.m4a')],text=True).strip()
        if not duration or duration=='N/A' or float(duration)<0.3:
            raise RuntimeError(f'{name}: empty speech output; run outside the sandbox to access the system speech service')
