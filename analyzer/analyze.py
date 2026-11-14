#!/usr/bin/env python3
"""Cadence v2 telemetry; one JSON request on stdin, one JSON result on stdout."""
import json
import math
import sys
from pathlib import Path
import numpy as np
import mido
from scipy.spatial.distance import cdist


MAX_PITCH_MATCH_WORK = 2_000_000
CHORD_TIME_TOLERANCE_SEC = 0.035
CHORD_BEAT_TOLERANCE = 0.20


def chord_clusters(notes):
    """Group tight onsets against the cluster start, never the previous note."""
    cluster = []
    for note in sorted(notes, key=lambda n: (n[1], n[0], n[2])):
        if cluster and (abs(note[0] - cluster[0][0]) > CHORD_TIME_TOLERANCE_SEC
                        or abs(note[1] - cluster[0][1]) > CHORD_BEAT_TOLERANCE):
            yield cluster
            cluster = []
        cluster.append(note)
    if cluster:
        yield cluster


def midi_features(path):
    midi = mido.MidiFile(path)
    if midi.type not in (0, 1):
        raise ValueError('Only Type 0/1 MIDI supported')
    tempo = 500000  # MIDI default: 120 BPM until an explicit set_tempo.
    seconds = 0.0
    beats = 0.0
    notes = []
    tempo_curve = [(0.0, 0.5)]
    for event in mido.merge_tracks(midi.tracks):
        seconds += mido.tick2second(event.time, midi.ticks_per_beat, tempo)
        beats += event.time / midi.ticks_per_beat
        if event.type == 'set_tempo':
            tempo = event.tempo
            tempo_curve.append((seconds, tempo / 1e6))
        elif event.type == 'note_on' and event.velocity > 0:
            notes.append((seconds, beats, event.note, event.velocity))
    if not notes:
        raise ValueError('No MIDI notes found')
    onsets = np.array(sorted(set(n[0] for n in notes)))
    beat_onsets = np.array(sorted(set(n[1] for n in notes)))
    normalized = np.diff(beat_onsets)
    timing = timing_metrics(onsets, normalized, tempo_curve)
    velocities = np.array([n[3] for n in notes])
    low = [n[3] for n in notes if n[2] < 60]
    high = [n[3] for n in notes if n[2] >= 60]
    # Chord-aware chroma vectors ordered by onset; independent of expressive velocity.
    features = []
    for cluster in chord_clusters(notes):
        vector = np.zeros(12)
        for note in cluster:
            vector[note[2] % 12] += 1
        features.append(vector / max(np.linalg.norm(vector), 1))
    return dict(duration=seconds, noteCount=len(notes), beatCount=int(beats),
                velocityRange=float(np.max(velocities)-np.min(velocities)),
                splitRegisterMeanDiff=float(np.mean(high)-np.mean(low)) if len(low)>=8 and len(high)>=8 else None,
                lowRegisterCount=len(low), highRegisterCount=len(high),
                rmsDynamicRangeDb=None, pitchMatchRate=None, **timing), np.array(features), notes


def timing_metrics(onsets, normalized, curve):
    if len(normalized) < 2:
        return dict(ioiCv=None, hesitationPauseCount=None, localTempoDeviation=None)
    positive = np.array(normalized)[np.array(normalized) > 0]
    cv = float(np.std(positive)/np.mean(positive)) if len(positive)>1 else None
    pauses = 0
    for index, delta in enumerate(np.diff(onsets)):
        candidates = [value for at, value in curve if at <= onsets[index]]
        local_beat = candidates[-1] if candidates else 0.5
        if delta > 1.8 * local_beat:
            pauses += 1
    # Relative variation of local beat periods records tempo-curve deviation separately.
    periods=np.array([period for _,period in curve],dtype=float)
    deviation=float(np.std(periods)/np.mean(periods)) if len(periods)>1 and np.mean(periods)>0 else 0.0
    return dict(ioiCv=cv, hesitationPauseCount=pauses, localTempoDeviation=deviation)


def mp3_features(path):
    import librosa
    y, sr = librosa.load(path, sr=22050, mono=True)
    if len(y) == 0:
        raise ValueError('Empty audio')
    duration = len(y)/sr
    onset_frames = librosa.onset.onset_detect(y=y, sr=sr, hop_length=512)
    onsets = librosa.frames_to_time(onset_frames, sr=sr, hop_length=512)
    _, beat_frames = librosa.beat.beat_track(y=y, sr=sr, hop_length=512)
    beat_times = librosa.frames_to_time(beat_frames, sr=sr, hop_length=512)
    intervals = np.diff(beat_times)
    # Local beat lengths from the tempo curve, not a single global BPM.
    curve = [(float(t), float(intervals[min(i,len(intervals)-1)])) for i,t in enumerate(beat_times)] if len(intervals) else []
    normalized = []
    if curve:
        for i, delta in enumerate(np.diff(onsets)):
            local = [v for at,v in curve if at <= onsets[i]]
            normalized.append(delta/(local[-1] if local else curve[0][1]))
    timing = timing_metrics(onsets, normalized, curve) if curve else dict(ioiCv=None,hesitationPauseCount=None,localTempoDeviation=None)
    rms = librosa.feature.rms(y=y)[0]
    db = 20*np.log10(np.maximum(rms,1e-10))
    active = db[db > np.max(db)-60]
    dynamic = float(np.percentile(active,95)-np.percentile(active,10)) if len(active)>1 else None
    chroma = librosa.feature.chroma_stft(y=y,sr=sr,hop_length=2048).T
    norms = np.linalg.norm(chroma,axis=1,keepdims=True)
    chroma = chroma/np.maximum(norms,1e-8)
    return dict(duration=duration,noteCount=len(onsets),beatCount=len(beat_times),
                velocityRange=None,splitRegisterMeanDiff=None,lowRegisterCount=0,highRegisterCount=0,
                rmsDynamicRangeDb=dynamic,pitchMatchRate=None,**timing),chroma,[]


def dtw_similarity(a,b):
    # Bound both work and memory while retaining each performance's temporal order.
    if len(a)==0 or len(b)==0:
        raise ValueError('Missing alignment features')
    a=a[np.linspace(0,len(a)-1,min(len(a),900)).astype(int)]
    b=b[np.linspace(0,len(b)-1,min(len(b),900)).astype(int)]
    costs=cdist(a,b,metric='euclidean')/math.sqrt(2)
    previous=np.full(len(b)+1,np.inf); previous[0]=0
    lengths=np.zeros(len(b)+1)
    for i in range(len(a)):
        current=np.full(len(b)+1,np.inf); new_lengths=np.zeros(len(b)+1)
        for j in range(len(b)):
            choices=[previous[j],previous[j+1],current[j]]
            choice=int(np.argmin(choices))
            current[j+1]=costs[i,j]+choices[choice]
            prior_lengths=[lengths[j],lengths[j+1],new_lengths[j]]
            new_lengths[j+1]=prior_lengths[choice]+1
        previous,lengths=current,new_lengths
    return float(max(0,1-previous[-1]/max(1,lengths[-1])))


def pitch_match(notes, measures):
    expected=[]
    for measure in measures:
        for part in measure.get('parts',[]):
            for note in part.get('notes',[]):
                if not note.get('isRest') and note.get('midi') is not None:
                    expected.append((measure.get('measureNumber',0),round(note['onsetBeat'],4),note['midi']))
    target=[n[2] for n in sorted(expected)]
    actual=[pitch for cluster in chord_clusters(notes) for pitch in sorted(n[2] for n in cluster)]
    if not target or not actual:
        return None
    if len(target)>12000 or len(actual)>12000 or len(target)*len(actual)>MAX_PITCH_MATCH_WORK:
        return None
    # LCS scores exact MIDI pitch while accounting for omissions/insertions.
    previous=np.zeros(len(target)+1,dtype=np.int32)
    for pitch in actual:
        current=np.zeros(len(target)+1,dtype=np.int32)
        for j,reference in enumerate(target):
            current[j+1]=previous[j]+1 if pitch==reference else max(previous[j+1],current[j])
        previous=current
    return float(previous[-1]/max(len(actual),len(target)))


def analyze(request):
    kind=request['fileType']
    extract=midi_features if kind=='midi' else mp3_features
    telemetry,features,notes=extract(request['path'])
    if kind=='midi' and request.get('scoreCoverage')=='full_musicxml':
        try:
            telemetry['pitchMatchRate']=pitch_match(notes,request.get('scoreMeasures') or [])
        except Exception:
            telemetry['pitchMatchRate']=None
    alignment=dict(similarity=None,durationRatio=None,reason='first_eligible_take')
    sufficient=telemetry['noteCount']>=5 and telemetry['duration']>=3
    comparability='baseline' if sufficient else 'inconclusive'
    if not sufficient:
        alignment['reason']='insufficient_notes_or_duration'
    baseline=request.get('baselinePath')
    if baseline and request.get('baselineFileType', kind) != kind:
        # Establish this format's first eligible baseline without comparing unlike telemetry.
        comparability='baseline' if sufficient else 'inconclusive'
        alignment['reason']='cross_format_limited'
        return dict(telemetry=telemetry,comparability=comparability,alignment=alignment)
    if baseline:
        comparability='inconclusive'
        try:
            old,old_features,_=extract(baseline)
            ratio=telemetry['duration']/old['duration'] if old['duration']>0 else 0
            similarity=dtw_similarity(features,old_features)
            alignment=dict(similarity=similarity,durationRatio=ratio,reason='alignment_failed_threshold')
            threshold=0.72 if kind=='midi' else 0.70
            if sufficient and old['noteCount']>=5 and old['duration']>=3 and 0.65<=ratio<=1.55 and similarity>=threshold:
                comparability='full';alignment['reason']='aligned'
        except Exception as error:
            alignment['reason']='alignment_failed: '+str(error)
    return dict(telemetry=telemetry,comparability=comparability,alignment=alignment)


if __name__=='__main__':
    try:
        result=analyze(json.load(sys.stdin))
        print(json.dumps(result,allow_nan=False))
    except Exception as error:
        print(json.dumps({'error':str(error)}),file=sys.stderr)
        sys.exit(1)
