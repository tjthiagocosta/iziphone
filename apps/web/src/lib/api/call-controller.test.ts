import { AVAILABILITY_LOOKUP_MAX_USERS } from '@repo/dto';
import { describe, expect, test, vi } from 'vitest';
import {
  fetchAvailability,
  fetchCallParties,
  fetchOwnAvailability,
  fetchRingingOffers,
  requestAnswerGrant,
  requestAskToVoicemail,
  requestDoNotDisturb,
  requestResume,
  requestTransfer,
  requestTransferComplete,
  requestTransferToVoicemail,
} from './call-controller';

function stubFetch(answer: (url: URL) => unknown) {
  const fetchMock = vi.fn(async (input: string) => {
    return new Response(JSON.stringify(answer(new URL(input))), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const idsIn = (url: URL) => url.searchParams.get('userIds')?.split(',') ?? [];

describe('fetchAvailability', () => {
  test('asks about every teammate, in lists the controller accepts', async () => {
    const userIds = Array.from(
      { length: AVAILABILITY_LOOKUP_MAX_USERS + 3 },
      (_, i) => `user-${i}`,
    );
    const fetchMock = stubFetch((url) => ({
      users: idsIn(url).map((userId) => ({
        userId,
        state: 'available',
        revision: 1,
      })),
    }));

    const users = await fetchAvailability('realtime-token', userIds);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const asked = fetchMock.mock.calls.map(([url]) => idsIn(new URL(url)));
    expect(asked.map((ids) => ids.length)).toEqual([
      AVAILABILITY_LOOKUP_MAX_USERS,
      3,
    ]);
    expect(users.map((user) => user.userId)).toEqual(userIds);
  });

  test('asks nothing about nobody', async () => {
    const fetchMock = stubFetch(() => ({ users: [] }));

    await expect(fetchAvailability('realtime-token', [])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses an answer that is not availability', async () => {
    stubFetch(() => ({ users: [{ userId: 'user-1', state: 'away' }] }));

    await expect(
      fetchAvailability('realtime-token', ['user-1']),
    ).rejects.toThrow();
  });
});

describe('own availability', () => {
  const snapshot = {
    availability: { userId: 'user-1', state: 'dnd', revision: 4 },
    doNotDisturb: true,
    doNotDisturbUntil: '2026-12-03T16:00:00.000Z',
  };

  test('reads it with the realtime token', async () => {
    const fetchMock = stubFetch(() => snapshot);

    await expect(fetchOwnAvailability('realtime-token')).resolves.toEqual(
      snapshot,
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(new URL(url).pathname).toBe('/api/voice/availability/me');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer realtime-token',
    );
  });

  test('switches do not disturb and answers with where the user stands now', async () => {
    const fetchMock = stubFetch(() => snapshot);

    await expect(
      requestDoNotDisturb('realtime-token', {
        doNotDisturb: true,
        duration: '1h',
      }),
    ).resolves.toEqual(snapshot);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(new URL(url).pathname).toBe(
      '/api/voice/availability/me/do-not-disturb',
    );
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({
      doNotDisturb: true,
      duration: '1h',
    });
  });
});

describe('transfers', () => {
  const answer = {
    success: true,
    conversationUuid: 'CAconv1',
    targetUserId: 'user-9',
  };

  function requestOf(fetchMock: ReturnType<typeof stubFetch>) {
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    return {
      path: new URL(url).pathname,
      method: init.method,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
  }

  test('a blind transfer is asked for with no ask in it', async () => {
    const fetchMock = stubFetch(() => answer);

    await expect(
      requestTransfer('realtime-token', 'CAleg1', 'user-9', false),
    ).resolves.toEqual({ conversationUuid: 'CAconv1' });
    expect(requestOf(fetchMock)).toEqual({
      path: '/api/voice/calls/CAleg1/transfer',
      method: 'POST',
      body: { targetUserId: 'user-9' },
    });
  });

  test('an ask is the same request with askFirst', async () => {
    const fetchMock = stubFetch(() => answer);

    await requestTransfer('realtime-token', 'CAleg1', 'user-9', true);
    expect(requestOf(fetchMock).body).toEqual({
      targetUserId: 'user-9',
      askFirst: true,
    });
  });

  test('completing an ask posts to the leg and checks the answer', async () => {
    const fetchMock = stubFetch(() => answer);

    await requestTransferComplete('realtime-token', 'CAleg1');
    expect(requestOf(fetchMock)).toMatchObject({
      path: '/api/voice/calls/CAleg1/transfer/complete',
      method: 'POST',
    });

    stubFetch(() => ({ success: true }));
    await expect(
      requestTransferComplete('realtime-token', 'CAleg1'),
    ).rejects.toThrow();
  });

  test("sending to a teammate's voicemail is a transfer with toVoicemail and no ask", async () => {
    const fetchMock = stubFetch(() => answer);

    await expect(
      requestTransferToVoicemail('realtime-token', 'CAleg1', 'user-9'),
    ).resolves.toEqual({ conversationUuid: 'CAconv1' });
    expect(requestOf(fetchMock)).toEqual({
      path: '/api/voice/calls/CAleg1/transfer',
      method: 'POST',
      body: { targetUserId: 'user-9', toVoicemail: true },
    });

    stubFetch(() => ({ success: true }));
    await expect(
      requestTransferToVoicemail('realtime-token', 'CAleg1', 'user-9'),
    ).rejects.toThrow();
  });

  test("sending to the asked teammate's voicemail posts to the leg with no body", async () => {
    const fetchMock = stubFetch(() => answer);

    await requestAskToVoicemail('realtime-token', 'CAleg1');
    expect(requestOf(fetchMock)).toEqual({
      path: '/api/voice/calls/CAleg1/transfer/voicemail',
      method: 'POST',
      body: undefined,
    });

    stubFetch(() => ({ success: true }));
    await expect(
      requestAskToVoicemail('realtime-token', 'CAleg1'),
    ).rejects.toThrow();
  });
});

describe('fetchCallParties', () => {
  test('reads the roster of the call of a leg', async () => {
    const roster = {
      conversationUuid: 'CAconv1',
      revision: 6,
      parties: [
        { role: 'customer', phoneNumber: '+15550100123', status: 'on-call' },
        { role: 'host', userId: 'user-1', status: 'on-call' },
      ],
      held: true,
      ask: { askedBy: 'user-1', userId: 'user-9', status: 'on-call' },
    };
    const fetchMock = stubFetch(() => roster);

    await expect(fetchCallParties('realtime-token', 'CAleg1')).resolves.toEqual(
      roster,
    );
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(new URL(url).pathname).toBe('/api/voice/calls/CAleg1/parties');
  });

  test('refuses an answer that is not a roster', async () => {
    stubFetch(() => ({ conversationUuid: 'CAconv1' }));

    await expect(
      fetchCallParties('realtime-token', 'CAleg1'),
    ).rejects.toThrow();
  });
});

describe('answering an offered call', () => {
  test('asks to answer the call by its conversation, with nothing in the body', async () => {
    const granted = {
      outcome: 'granted',
      grant: 'an-answer-grant',
      expiresInSeconds: 10,
    };
    const fetchMock = stubFetch(() => granted);

    await expect(
      requestAnswerGrant('realtime-token', 'CAconv/1'),
    ).resolves.toEqual(granted);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(new URL(url).pathname).toBe('/api/voice/offers/CAconv%2F1/answer');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
  });

  test('behind a call, names the leg of the call to set aside in the body', async () => {
    const fetchMock = stubFetch(() => ({
      outcome: 'granted',
      grant: 'an-answer-grant',
      expiresInSeconds: 10,
    }));

    await requestAnswerGrant('realtime-token', 'CAconv2', 'CA_first');

    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toEqual({ setAside: 'CA_first' });
  });

  test.each([
    [{ outcome: 'being-answered', answeringUserId: 'user-2' }],
    [{ outcome: 'gone' }],
    [{ outcome: 'refused', reason: 'cannot-hold' }],
  ])('resolves to %o, which is an answer and not a failure', async (answer) => {
    stubFetch(() => answer);

    await expect(
      requestAnswerGrant('realtime-token', 'CAconv1'),
    ).resolves.toEqual(answer);
  });

  test('refuses an answer it does not know', async () => {
    stubFetch(() => ({ outcome: 'granted' }));

    await expect(
      requestAnswerGrant('realtime-token', 'CAconv1'),
    ).rejects.toThrow();
  });
});

describe('fetchRingingOffers', () => {
  test('reads the calls ringing the user as their offers', async () => {
    const offer = {
      conversationUuid: 'CAconv1',
      from: '+15550100123',
      to: '+15550100111',
    };
    const fetchMock = stubFetch(() => ({ offers: [offer] }));

    await expect(fetchRingingOffers('realtime-token')).resolves.toEqual([
      offer,
    ]);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(new URL(url).pathname).toBe('/api/voice/offers');
  });

  test('refuses an answer that is not a list of offers', async () => {
    stubFetch(() => ({ offers: [{ conversationUuid: 'CAconv1' }] }));

    await expect(fetchRingingOffers('realtime-token')).rejects.toThrow();
  });
});

describe('requestResume', () => {
  test('brings the call of the leg back, naming the leg of the call to set aside in its place', async () => {
    const fetchMock = stubFetch(() => ({
      success: true,
      conversationUuid: 'CAconv1',
      setAside: 'CAconv2',
    }));

    await requestResume('realtime-token', 'CA/first', 'CA_second');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(new URL(url).pathname).toBe('/api/voice/calls/CA%2Ffirst/resume');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ setAside: 'CA_second' });
  });

  test('with no call on the phone, names none', async () => {
    const fetchMock = stubFetch(() => ({
      success: true,
      conversationUuid: 'CAconv1',
    }));

    await requestResume('realtime-token', 'CA_first');

    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toEqual({});
  });

  test('refuses an answer that is not a resume', async () => {
    stubFetch(() => ({ success: true }));

    await expect(requestResume('realtime-token', 'CA_first')).rejects.toThrow();
  });
});
