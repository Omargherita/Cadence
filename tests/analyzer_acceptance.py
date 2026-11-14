import importlib.util
import tempfile
from time import perf_counter
from pathlib import Path
from unittest.mock import patch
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
    # Optional score analysis must preserve telemetry and successful baseline alignment.
    request=dict(path=str(base),fileType='midi',baselinePath=str(base))
    core=a.analyze(request)
    assert core['comparability']=='full' and core['alignment']['reason']=='aligned',core
    assert core['telemetry']['duration']==16 and core['telemetry']['noteCount']==32 and core['telemetry']['ioiCv']==0,core
    for malformed in [None,42,'invalid',{'parts':[]},[dict(parts=[dict(notes=[dict(midi=60)])])]]:
        result=a.analyze(dict(request,scoreCoverage='full_musicxml',scoreMeasures=malformed))
        assert result['telemetry']['pitchMatchRate'] is None,result
        assert result==core,(malformed,result)
    with patch.object(a,'pitch_match',side_effect=RuntimeError('matching failed')):
        result=a.analyze(dict(request,scoreCoverage='full_musicxml',scoreMeasures=[]))
    assert result==core,result
    score=[dict(parts=[dict(notes=[dict(onsetBeat=n[1],midi=n[2]) for n in notes])])]
    assert a.analyze(dict(request,scoreCoverage='full_musicxml',scoreMeasures=score))['telemetry']['pitchMatchRate']==1
    print('Optional pitch matching failures preserve core telemetry and alignment passed')
# Reject excessive DP work before allocating any DP rows, even below the axis cap.
for count in [2000,2500,12000]:
    notes=[(0,i,60,80) for i in range(count)]
    measures=[dict(parts=[dict(notes=[dict(onsetBeat=i,midi=60) for i in range(count)])])]
    assert count<=12000 and count*count>a.MAX_PITCH_MATCH_WORK
    started=perf_counter()
    with patch.object(a.np,'zeros',side_effect=AssertionError('DP row allocated over budget')):
        assert a.pitch_match(notes,measures) is None
    assert perf_counter()-started<1,'Over-budget pitch matching did not return promptly'
assert a.pitch_match([],measures) is None
assert a.pitch_match(notes,[]) is None
with patch.object(a,'MAX_PITCH_MATCH_WORK',len(exact)*len(exact)):
    assert a.pitch_match(exact,[dict(parts=[dict(notes=[dict(onsetBeat=n[1],midi=n[2]) for n in exact])])])==1
# A normal long take remains within budget and retains exact pitch accuracy.
notes=[(0,i,60+i%12,80) for i in range(1400)]
measures=[dict(parts=[dict(notes=[dict(onsetBeat=n[1],midi=n[2]) for n in notes])])]
assert a.pitch_match(notes,measures)==1
print('Pitch matching work budget and normal 1400-note take passed')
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

# Chord onset jitter must preserve both score accuracy and baseline chroma frames.
chords=[(60,64,67),(62,65,69),(59,63,67),(60,65,69)]*2
chord_score=[]
for measure_index in range(4):
    score_notes=[]
    for beat_index in range(2):
        pitches=chords[measure_index*2+beat_index]
        # Tiny score onset differences and shuffled part order describe one chord.
        for index,pitch in enumerate(reversed(pitches)):
            score_notes.append(dict(onsetBeat=beat_index*2+index*0.000001,midi=pitch))
    chord_score.append(dict(measureNumber=measure_index+1,parts=[dict(notes=score_notes[::2]),dict(notes=score_notes[1::2])]))

def make_chords(path,spacing=0,order='reverse',error=None):
    midi=mido.MidiFile(type=1,ticks_per_beat=480)
    track=mido.MidiTrack();midi.tracks.append(track)
    previous_tick=0
    for chord_index,chord in enumerate(chords):
        pitches=list(chord)
        if error=='wrong': pitches[1]-=1
        elif error=='missing': pitches.pop(1)
        elif error=='extra': pitches.append(chord[0]+1)
        if order=='reverse': pitches.reverse()
        elif order=='shuffle': pitches=pitches[1:]+pitches[:1]
        for note_index,pitch in enumerate(pitches):
            tick=chord_index*960+note_index*spacing
            track.append(mido.Message('note_on',note=pitch,velocity=80,time=tick-previous_tick))
            previous_tick=tick
    track.append(mido.MetaMessage('end_of_track',time=len(chords)*960-previous_tick))
    midi.save(path)

with tempfile.TemporaryDirectory(prefix='cadence-chord-acceptance-') as d:
    d=Path(d);baseline=d/'block.mid';take=d/'take.mid'
    make_chords(baseline,order='ascending')
    _,block_features,_=a.midi_features(baseline)
    assert len(block_features)==len(chords)
    request=dict(path=str(take),fileType='midi',baselinePath=str(baseline),scoreCoverage='full_musicxml',scoreMeasures=chord_score)
    # 10.4–25 ms total spread, with reversed and shuffled arrival order.
    for spacing in [5,12]:
        for order in ['reverse','shuffle']:
            make_chords(take,spacing=spacing,order=order)
            result=a.analyze(request)
            assert result['telemetry']['pitchMatchRate']==1.0,result
            assert result['alignment']['similarity']==1.0 and result['comparability']=='full',result
            _,jitter_features,_=a.midi_features(take)
            assert np.array_equal(jitter_features,block_features)
    for error in ['wrong','missing','extra']:
        make_chords(take,spacing=12,error=error)
        result=a.analyze(request)
        assert result['telemetry']['pitchMatchRate']<1.0,(error,result)
    # 80 ms between keys remains a chronological arpeggio, even in ascending order.
    for order in ['reverse','ascending']:
        make_chords(take,spacing=77,order=order)
        result=a.analyze(request)
        _,rolled_features,_=a.midi_features(take)
        assert len(rolled_features)==3*len(chords)
        assert result['alignment']['similarity']<1.0,result
        if order=='reverse': assert result['telemetry']['pitchMatchRate']<1.0,result
    # Adjacent 25 ms gaps must not chain into a single 50 ms chord.
    make_chords(take,spacing=24)
    _,features,_=a.midi_features(take)
    assert len(features)==2*len(chords)
    assert a.analyze(request)['telemetry']['pitchMatchRate']<1.0
print('Micro-timed chords match score and baseline; wrong, extra, missing and rolled notes remain penalized')

# Both tolerances are inclusive, independent, and anchored to the first onset.
origin=(0,0,67,80)
assert len(list(a.chord_clusters([origin,(0.035,0.20,60,80)])))==1
for outside in [(0.035001,0.1,60,80),(0.01,0.200001,60,80)]:
    assert len(list(a.chord_clusters([origin,outside])))==2
chain=[origin,(0.025,0.15,64,80),(0.030,0.30,60,80)]
assert [len(c) for c in a.chord_clusters(chain)]==[2,1]
assert list(a.chord_clusters(reversed(chain)))==list(a.chord_clusters(chain))
single_chord=[dict(measureNumber=1,parts=[dict(notes=[dict(onsetBeat=0,midi=p) for p in [60,64,67]])])]
assert a.pitch_match([(0,i,p,80) for i,p in enumerate([67,64,60])],single_chord)<1.0
print('Chord time/beat boundaries, non-chaining and synthetic sequential notes passed')
