/*
 * The sound of a call offered to the user. Nothing rings the Twilio device
 * for it, so the softphone makes the sound itself: the two tones of a
 * telephone ring, two seconds on and four off, generated here so that there
 * is no file to ship or to fail to load. A call offered while the user talks
 * on another has a quieter sound of its own (`startWaitingTone`), which
 * does not drown the conversation.
 */

/** The part of the Web Audio API the ringtone uses. */
export type RingtoneAudio = Pick<
  AudioContext,
  | 'currentTime'
  | 'destination'
  | 'createOscillator'
  | 'createGain'
  | 'resume'
  | 'close'
>;

/** A sound made of the same bursts, again and again. */
interface Pattern {
  tonesHz: readonly number[];
  burstSeconds: number;
  cycleSeconds: number;
  volume: number;
}

const RING: Pattern = {
  tonesHz: [440, 480],
  burstSeconds: 2,
  cycleSeconds: 6,
  /** Quiet enough to talk over: the card on screen is the louder signal. */
  volume: 0.08,
};

/** One short beep every few seconds, at half the ring's volume. */
const WAITING: Pattern = {
  tonesHz: [440],
  burstSeconds: 0.3,
  cycleSeconds: 5,
  volume: 0.04,
};

/** Bursts are laid out this far ahead, and topped up at half of it. */
const SCHEDULED_CYCLES = 4;

/**
 * Starts ringing and returns what stops it. A browser that will not make the
 * sound leaves the ring silent: it plays nothing on a page the user has not
 * yet clicked or typed in, and the offer on screen does not depend on it.
 */
export function startRingtone(
  createAudio: () => RingtoneAudio = () => new AudioContext(),
): () => void {
  return play(RING, createAudio);
}

/**
 * The sound of a call offered while the user talks on another, quiet and
 * short enough to talk over: started and stopped as `startRingtone` is.
 */
export function startWaitingTone(
  createAudio: () => RingtoneAudio = () => new AudioContext(),
): () => void {
  return play(WAITING, createAudio);
}

function play(pattern: Pattern, createAudio: () => RingtoneAudio): () => void {
  let audio: RingtoneAudio;
  try {
    audio = createAudio();
  } catch {
    // No Web Audio here, or the browser refused another context: a silent
    // ring, as above.
    return () => {};
  }

  const gain = audio.createGain();
  gain.gain.value = 0;
  gain.connect(audio.destination);
  const oscillators = pattern.tonesHz.map((frequency) => {
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start();
    return oscillator;
  });

  let nextBurstAt = audio.currentTime;
  const scheduleBursts = () => {
    const until = audio.currentTime + SCHEDULED_CYCLES * pattern.cycleSeconds;
    while (nextBurstAt < until) {
      gain.gain.setValueAtTime(pattern.volume, nextBurstAt);
      gain.gain.setValueAtTime(0, nextBurstAt + pattern.burstSeconds);
      nextBurstAt += pattern.cycleSeconds;
    }
  };
  scheduleBursts();
  const topUp = setInterval(
    scheduleBursts,
    (SCHEDULED_CYCLES * pattern.cycleSeconds * 1000) / 2,
  );

  // A context made before the user touched the page starts suspended, and
  // resuming it fails for the same reason: the silent ring, again.
  audio.resume().catch(() => {});

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(topUp);
    for (const oscillator of oscillators) {
      oscillator.stop();
    }
    // Closing frees the audio device; a context that will not close is
    // silent already, its oscillators stopped.
    audio.close().catch(() => {});
  };
}
