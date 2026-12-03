/*
 * The ringing tone a caller hears while the first ring of their call is on:
 * the North American ringback, 440 Hz and 480 Hz together, two seconds on
 * and four off. The controller makes the audio itself rather than pointing
 * Twilio at a file somebody else hosts, and serves it at
 * `RINGBACK_AUDIO_PATH` for Twilio's `<Play>` to fetch. One file is one
 * cadence, so that each loop of the wait asks the controller again what the
 * caller should hear (`waitingSoundOf`).
 */

/** Where the controller serves the ringback tone, under its public URL. */
export const RINGBACK_AUDIO_PATH = '/audio/ringback.wav';

export const RINGBACK = {
  /** The telephone network's own rate; Twilio plays it as it is. */
  SAMPLE_RATE: 8000,
  FREQUENCIES_HZ: [440, 480],
  ON_MS: 2000,
  OFF_MS: 4000,
  /**
   * Each tone's peak, as a share of full scale: together they stay under
   * half of it, as loud as a ringing tone needs to be and far from clipping.
   */
  TONE_LEVEL: 0.2,
} as const;

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;
const FULL_SCALE = 32767;

/**
 * One cadence of the ringback as a WAV file: 16-bit PCM, mono, the tone
 * first and the silence after it. Both tones go through a whole number of
 * cycles in the two seconds, so the tone starts and stops at zero, without a
 * click.
 */
export function ringbackWav(): Buffer {
  const { SAMPLE_RATE, FREQUENCIES_HZ, ON_MS, OFF_MS, TONE_LEVEL } = RINGBACK;
  const toneSamples = (SAMPLE_RATE * ON_MS) / 1000;
  const samples = (SAMPLE_RATE * (ON_MS + OFF_MS)) / 1000;
  const dataBytes = samples * BYTES_PER_SAMPLE;
  // Allocated zeroed: everything after the tone is already the silence.
  const wav = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);

  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(WAV_HEADER_BYTES - 8 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  wav.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  wav.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);

  for (let index = 0; index < toneSamples; index += 1) {
    const seconds = index / SAMPLE_RATE;
    const level = FREQUENCIES_HZ.reduce(
      (sum, hertz) =>
        sum + TONE_LEVEL * Math.sin(2 * Math.PI * hertz * seconds),
      0,
    );
    wav.writeInt16LE(
      Math.round(level * FULL_SCALE),
      WAV_HEADER_BYTES + index * BYTES_PER_SAMPLE,
    );
  }

  return wav;
}
