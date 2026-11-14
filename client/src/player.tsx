import { useEffect, useRef, useState } from "react";
import type { Take } from "./api";
export function TakePlayer({ take }: { take: Take }) {
  const [playing, setPlaying] = useState(false),
    [error, setError] = useState("");
  const live = useRef(true);
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      cleanup.current();
    };
  }, [take.id]);
  if (take.file_type === "mp3")
    return (
      <audio
        aria-label={`Take ${take.take_number} playback`}
        controls
        preload="none"
        src={`/api/v2/media/${take.asset_id}`}
      />
    );
  async function play() {
    if (playing) {
      cleanup.current();
      return;
    }
    try {
      const [{ Midi }, Tone] = await Promise.all([
        import("@tonejs/midi"),
        import("tone"),
      ]);
      await Tone.start();
      const response = await fetch(`/api/v2/media/${take.asset_id}`);
      if (!response.ok) throw new Error("Take audio unavailable");
      const data = await response.arrayBuffer();
      if (!live.current) return;
      const midi = new Midi(data),
        synth = new Tone.PolySynth(Tone.Synth).toDestination();
      synth.volume.value = -18;
      let stopped = false,
        timer: ReturnType<typeof setTimeout> | undefined;
      cleanup.current = () => {
        stopped = true;
        synth.releaseAll();
        synth.dispose();
        clearTimeout(timer);
        setPlaying(false);
      };
      const at = Tone.now() + 0.1;
      for (const track of midi.tracks)
        for (const n of track.notes)
          if (!stopped)
            synth.triggerAttackRelease(
              n.name,
              Math.max(n.duration, 0.02),
              at + n.time,
              n.velocity,
            );
      setPlaying(true);
      timer = setTimeout(() => cleanup.current(), (midi.duration + 0.5) * 1000);
    } catch (e) {
      setError((e as Error).message);
      setPlaying(false);
    }
  }
  return (
    <div>
      <button
        aria-label={`${playing ? "Stop" : "Play"} MIDI take ${take.take_number}`}
        onClick={play}
      >
        {playing ? "Stop MIDI" : "Play MIDI"}
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
