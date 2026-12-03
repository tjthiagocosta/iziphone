import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type RingtoneAudio,
  startRingtone,
  startWaitingTone,
} from './ringtone';

/** A stand-in for the browser's audio that records what it was asked to play. */
function fakeAudio() {
  const volume = { value: 1, setValueAtTime: vi.fn() };
  const gain = { gain: volume, connect: vi.fn() };
  const oscillators: Array<{
    frequency: { value: number };
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  const audio = {
    currentTime: 10,
    destination: { name: 'speakers' },
    createGain: vi.fn(() => gain),
    createOscillator: vi.fn(() => {
      const oscillator = {
        frequency: { value: 0 },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      };
      oscillators.push(oscillator);
      return oscillator;
    }),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };

  return {
    audio,
    create: () => audio as unknown as RingtoneAudio,
    gain,
    volume,
    oscillators,
    /** When the sound is switched on, in the audio clock's seconds. */
    get burstsStartAt(): number[] {
      return volume.setValueAtTime.mock.calls
        .filter(([value]) => value > 0)
        .map(([, at]) => at as number);
    },
    /** When the sound is switched off. */
    get burstsEndAt(): number[] {
      return volume.setValueAtTime.mock.calls
        .filter(([value]) => value === 0)
        .map(([, at]) => at as number);
    },
  };
}

describe('startRingtone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('plays the two tones of a telephone ring through the speakers', () => {
    const fake = fakeAudio();

    startRingtone(fake.create);

    expect(
      fake.oscillators.map((oscillator) => oscillator.frequency.value),
    ).toEqual([440, 480]);
    for (const oscillator of fake.oscillators) {
      expect(oscillator.connect).toHaveBeenCalledWith(fake.gain);
      expect(oscillator.start).toHaveBeenCalledOnce();
    }
    expect(fake.gain.connect).toHaveBeenCalledWith(fake.audio.destination);
  });

  test('rings at once, two seconds on and four off', () => {
    const fake = fakeAudio();

    startRingtone(fake.create);

    expect(fake.burstsStartAt.slice(0, 3)).toEqual([10, 16, 22]);
    expect(fake.burstsEndAt.slice(0, 3)).toEqual([12, 18, 24]);
  });

  test('is silent between rings from the start', () => {
    const fake = fakeAudio();

    startRingtone(fake.create);

    expect(fake.volume.value).toBe(0);
  });

  test('keeps ringing for as long as it is left to, without laying a ring out twice', () => {
    const fake = fakeAudio();
    startRingtone(fake.create);

    // A minute on: the audio clock moves with the wall clock.
    for (let elapsed = 12; elapsed <= 60; elapsed += 12) {
      fake.audio.currentTime = 10 + elapsed;
      vi.advanceTimersByTime(12_000);
    }

    const starts = fake.burstsStartAt;
    expect(new Set(starts).size).toBe(starts.length);
    expect(starts).toContain(10 + 60);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  test('asks a context the browser started suspended to play', () => {
    const fake = fakeAudio();

    startRingtone(fake.create);

    expect(fake.audio.resume).toHaveBeenCalledOnce();
  });

  test('stopping silences the tones, frees the audio and lays out no more rings', () => {
    const fake = fakeAudio();
    const stop = startRingtone(fake.create);
    const scheduled = fake.volume.setValueAtTime.mock.calls.length;

    stop();
    fake.audio.currentTime = 100;
    vi.advanceTimersByTime(60_000);

    for (const oscillator of fake.oscillators) {
      expect(oscillator.stop).toHaveBeenCalledOnce();
    }
    expect(fake.audio.close).toHaveBeenCalledOnce();
    expect(fake.volume.setValueAtTime).toHaveBeenCalledTimes(scheduled);
  });

  test('stopping twice stops once', () => {
    const fake = fakeAudio();
    const stop = startRingtone(fake.create);

    stop();
    stop();

    expect(fake.audio.close).toHaveBeenCalledOnce();
    for (const oscillator of fake.oscillators) {
      expect(oscillator.stop).toHaveBeenCalledOnce();
    }
  });

  test('a browser that will not play leaves the ring silent instead of failing', async () => {
    const fake = fakeAudio();
    fake.audio.resume.mockRejectedValueOnce(new Error('NotAllowedError'));
    fake.audio.close.mockRejectedValueOnce(new Error('InvalidStateError'));

    const stop = startRingtone(fake.create);
    stop();
    // Let the two refusals land: an unhandled one fails the test run.
    await vi.runAllTimersAsync();

    expect(fake.audio.close).toHaveBeenCalledOnce();
  });

  test('a browser with no audio at all rings silently', () => {
    const stop = startRingtone(() => {
      throw new Error('AudioContext is not defined');
    });

    expect(() => stop()).not.toThrow();
  });
});

describe('startWaitingTone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('beeps once every five seconds, shorter and quieter than the ring', () => {
    const waiting = fakeAudio();
    const ring = fakeAudio();

    startWaitingTone(waiting.create);
    startRingtone(ring.create);

    expect(
      waiting.oscillators.map((oscillator) => oscillator.frequency.value),
    ).toEqual([440]);
    expect(waiting.burstsStartAt.slice(0, 3)).toEqual([10, 15, 20]);
    expect(waiting.burstsEndAt.slice(0, 3)).toEqual([10.3, 15.3, 20.3]);
    const loudest = (fake: ReturnType<typeof fakeAudio>) =>
      Math.max(
        ...fake.volume.setValueAtTime.mock.calls.map(([value]) => value),
      );
    expect(loudest(waiting)).toBeLessThan(loudest(ring));
  });

  test('stopping silences it and frees the audio', () => {
    const fake = fakeAudio();
    const stop = startWaitingTone(fake.create);

    stop();

    expect(fake.oscillators[0]?.stop).toHaveBeenCalledOnce();
    expect(fake.audio.close).toHaveBeenCalledOnce();
  });
});
