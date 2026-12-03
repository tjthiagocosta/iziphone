import { describe, expect, test } from 'vitest';
import { RINGBACK, ringbackWav } from './ringback.js';

const HEADER = 44;
const RATE = RINGBACK.SAMPLE_RATE;

/** The samples of a 16-bit mono WAV, as numbers. */
function samplesOf(wav: Buffer): number[] {
  const samples: number[] = [];
  for (let offset = HEADER; offset < wav.length; offset += 2) {
    samples.push(wav.readInt16LE(offset));
  }
  return samples;
}

/** How strongly `hertz` is in the samples: the Goertzel filter's power. */
function powerAt(samples: readonly number[], hertz: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * hertz) / RATE);
  let [previous, beforePrevious] = [0, 0];
  for (const sample of samples) {
    const current = sample + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = current;
  }
  return (
    previous * previous +
    beforePrevious * beforePrevious -
    coefficient * previous * beforePrevious
  );
}

describe('ringbackWav', () => {
  const wav = ringbackWav();
  const samples = samplesOf(wav);
  const toneSamples = (RATE * RINGBACK.ON_MS) / 1000;
  const tone = samples.slice(0, toneSamples);
  const silence = samples.slice(toneSamples);

  test('is a 16-bit PCM mono WAV at the telephone rate', () => {
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.toString('ascii', 12, 16)).toBe('fmt ');
    expect(wav.readUInt32LE(16)).toBe(16);
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.readUInt32LE(28)).toBe(16000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(wav.length - HEADER);
  });

  test('lasts one cadence: two seconds of tone, then four of silence', () => {
    expect(samples).toHaveLength(6 * RATE);
    expect(tone).toHaveLength(2 * RATE);
    expect(silence).toHaveLength(4 * RATE);
    expect(silence.every((sample) => sample === 0)).toBe(true);
  });

  test('the tone is 440 Hz and 480 Hz together, and nothing else to speak of', () => {
    const at440 = powerAt(tone, 440);
    const at480 = powerAt(tone, 480);
    expect(at480 / at440).toBeCloseTo(1, 1);
    for (const elsewhere of [350, 400, 620, 1000]) {
      expect(powerAt(tone, elsewhere)).toBeLessThan(at440 / 1000);
    }
  });

  test('the tone sounds throughout its two seconds, well under full scale, starting from silence', () => {
    const quarter = RATE / 4;
    for (let from = 0; from < toneSamples; from += quarter) {
      const loudest = Math.max(
        ...tone.slice(from, from + quarter).map(Math.abs),
      );
      expect(loudest).toBeGreaterThan(5000);
    }
    expect(Math.max(...tone.map(Math.abs))).toBeLessThanOrEqual(
      Math.round(2 * RINGBACK.TONE_LEVEL * 32767),
    );
    expect(tone[0]).toBe(0);
  });

  test('is the same every time it is made', () => {
    expect(ringbackWav().equals(wav)).toBe(true);
  });
});
