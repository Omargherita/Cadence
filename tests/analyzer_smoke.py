"""Standalone implementation smoke checks using the isolated v2 interpreter."""
import json
import math
import subprocess
import tempfile
from pathlib import Path
import numpy as np
import mido
import soundfile as sf
import sys

script=Path(__file__).resolve().parents[1]/'analyzer/analyze.py'
def invoke(path,kind,baseline=None,**extra):
    p=subprocess.run([sys.executable,str(script)],input=json.dumps(dict(path=str(path),fileType=kind,baselinePath=str(baseline) if baseline else None,**extra)),capture_output=True,text=True,check=True)
    return json.loads(p.stdout)
with tempfile.TemporaryDirectory(prefix='cadence-analyzer-') as directory:
    directory=Path(directory)
    midi=mido.MidiFile(type=0); track=mido.MidiTrack();midi.tracks.append(track)
    for index in range(32):
        track.append(mido.Message('note_on',note=48+(index%24),velocity=45+index%35,time=0 if index==0 else 240))
        track.append(mido.Message('note_off',note=48+(index%24),velocity=0,time=240))
    first=directory/'first.mid';midi.save(first)
    baseline=invoke(first,'midi');assert baseline['comparability']=='baseline',baseline
    assert baseline['telemetry']['duration']>=3 and baseline['telemetry']['noteCount']==32
    aligned=invoke(first,'midi',first);assert aligned['comparability']=='full',aligned
    assert aligned['alignment']['similarity']>=0.72
    missing=invoke(first,'midi',directory/'missing.mid');assert missing['comparability']=='inconclusive',missing
    rate=22050;t=np.arange(rate*8)/rate
    envelope=(0.1+0.6*(0.5+0.5*np.sin(2*np.pi*0.5*t)))
    signal=envelope*(np.sin(2*np.pi*261.63*t)+0.3*np.sin(2*np.pi*329.63*t))
    wav=directory/'tone.wav'; mp3=directory/'tone.mp3';sf.write(wav,signal,rate)
    subprocess.run(['ffmpeg','-v','error','-i',str(wav),str(mp3)],check=True)
    audio=invoke(mp3,'mp3');assert audio['telemetry']['rmsDynamicRangeDb']>0,audio
    assert audio['telemetry']['pitchMatchRate'] is None and audio['telemetry']['splitRegisterMeanDiff'] is None
    print(json.dumps({'midi_baseline':baseline,'midi_aligned':aligned,'missing_alignment':missing,'mp3':audio},indent=2))
    print('Analyzer smoke: 4 cases passed')
