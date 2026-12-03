/*
 * The sound of a call that rings by its offer. Twilio's device plays its own
 * ring for a call it is rung for; nothing rings the device for these, so the
 * softphone makes the sound itself: the two tones of a telephone ring, two
 * seconds on and four off, generated here so that there is no file to ship
 * or to fail to load.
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

const TONES_HZ = [440, 480];
const RING_SECONDS = 2;
const CYCLE_SECONDS = 6;
/** Quiet enough to talk over: the card on screen is the louder signal. */
const VOLUME = 0.08;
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
  const oscillators = TONES_HZ.map((frequency) => {
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start();
    return oscillator;
  });

  let nextBurstAt = audio.currentTime;
  const scheduleBursts = () => {
    const until = audio.currentTime + SCHEDULED_CYCLES * CYCLE_SECONDS;
    while (nextBurstAt < until) {
      gain.gain.setValueAtTime(VOLUME, nextBurstAt);
      gain.gain.setValueAtTime(0, nextBurstAt + RING_SECONDS);
      nextBurstAt += CYCLE_SECONDS;
    }
  };
  scheduleBursts();
  const topUp = setInterval(
    scheduleBursts,
    (SCHEDULED_CYCLES * CYCLE_SECONDS * 1000) / 2,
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
