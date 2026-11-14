import importlib.util
import tempfile
from pathlib import Path
import mido
import numpy as np
spec=importlib.util.spec_from_file_location('analyzer',Path(__file__).resolve().parents[1]/'analyzer/analyze.py')
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)

def make(path,tempo=False,speed=1,pitches=None):
    midi=mido.MidiFile(type=1);track=mido.MidiTrack();midi.tracks.append(track)
    for i in range(32):
        if tempo: track.append(mido.MetaMessage('set_tempo',tempo=int((500000+i*4000)*speed),time=0))
        track.append(mido.Message('note_on',note=(pitches or list(range(48,72)))[i%len(pitches or list(range(48,72)))],velocity=50+i%32,time=0 if i==0 else 480))
    track.append(mido.MetaMessage('end_of_track',time=480));midi.save(path)
with tempfile.TemporaryDirectory(prefix='cadence-analyzer-acceptance-') as d:
    d=Path(d);base=d/'base.mid';rubato=d/'rubato.mid';slow=d/'slow.mid';make(base);make(rubato,True);make(slow,True,3)
    t,features,notes=a.midi_features(base);assert t['duration']==16, t # 32 quarter notes with default 120 BPM
    result=a.analyze(dict(path=str(rubato),fileType='midi',baselinePath=str(base)));assert result['comparability']=='full',result
    assert result['telemetry']['ioiCv']==0 and result['telemetry']['hesitationPauseCount']==0,result
    assert a.analyze(dict(path=str(slow),fileType='midi',baselinePath=str(base)))['comparability']=='inconclusive'
    cross=a.analyze(dict(path=str(base),fileType='midi',baselinePath=str(base),baselineFileType='mp3'));assert cross['alignment']['reason']=='cross_format_limited' and cross['comparability']=='baseline'
    assert a.dtw_similarity(np.eye(12),np.eye(12))==1
    assert a.dtw_similarity(np.tile(np.eye(12)[0],(10,1)),np.tile(np.eye(12)[6],(10,1)))<0.70
    # Same extrema, different interior notes: pitch accuracy compares notes, not pitch range.
    exact=[(0,i,60+i%5,80) for i in range(20)]
    wrong=[(0,i,[60,63,63,63,64][i%5],80) for i in range(20)]
    measures=[dict(measureNumber=1,parts=[dict(notes=[dict(onsetBeat=i,midi=n[2],isRest=False) for i,n in enumerate(exact)])])]
    assert a.pitch_match(exact,measures)==1 and a.pitch_match(wrong,measures)<0.7
    print('Analyzer acceptance: default 120 BPM, DTW, rubato, duration thresholds, cross format, exact note mismatch passed')
# Test the exact inclusive DTW and duration-ratio gates for both formats.
original_midi,original_mp3,original_dtw=a.midi_features,a.mp3_features,a.dtw_similarity
for kind,threshold in [('midi',0.72),('mp3',0.70)]:
    for similarity,ratio,expected in [(threshold,0.65,'full'),(threshold,1.55,'full'),(threshold-0.001,1,'inconclusive'),(threshold,0.649,'inconclusive'),(threshold,1.551,'inconclusive')]:
        def features_for(path):
            t=dict(duration=10 if path=='baseline' else ratio*10,noteCount=30)
            return t,np.eye(12),[]
        a.midi_features=a.mp3_features=features_for
        a.dtw_similarity=lambda *args: similarity
        result=a.analyze(dict(path='current',fileType=kind,baselinePath='baseline'))
        assert result['comparability']==expected,(kind,similarity,ratio,result)
a.midi_features,a.mp3_features,a.dtw_similarity=original_midi,original_mp3,original_dtw
print('Exact MIDI/MP3 DTW and duration-ratio boundaries passed')
