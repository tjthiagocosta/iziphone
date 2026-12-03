import { type RingPhonesRequest, RingPhonesRequestSchema } from '@repo/dto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { testControllerConfig } from '../test/route-test-helpers.js';
import { createPhoneRinger, RING_PHONES_TIMEOUT_MS } from './phone-ringer.js';

const request: RingPhonesRequest = {
  userIds: ['user-1', 'user-2'],
  offeredAt: '2026-12-03T15:00:00.000Z',
  call: {
    conversationUuid: 'CAcall1',
    from: '+15555550123',
    to: '+15555550100',
    routingType: 'DEPARTMENT',
    departmentName: 'Support',
  },
};

describe('createPhoneRinger', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const ringer = createPhoneRinger({
    internalApi: testControllerConfig.internalApi,
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });

  test('posts the offer to the API with the internal token and resolves to its answer', async () => {
    fetchMock.mockResolvedValue(Response.json({ devices: 3, sent: 2 }));

    await expect(ringer.ringPhones(request)).resolves.toEqual({
      devices: 3,
      sent: 2,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(
      `${testControllerConfig.internalApi.url}/internal/phones/ring`,
    );
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testControllerConfig.internalApi.token}`,
        'Content-Type': 'application/json',
      },
    });
    expect(
      RingPhonesRequestSchema.parse(JSON.parse(String(init?.body))),
    ).toEqual(request);
  });

  test('gives up on an API that does not answer in time', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => timeout(5));
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason),
          );
        }),
    );

    await expect(ringer.ringPhones(request)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(timeoutSpy).toHaveBeenCalledWith(RING_PHONES_TIMEOUT_MS);
  });

  test('rejects when the API cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await expect(ringer.ringPhones(request)).rejects.toThrow('ECONNREFUSED');
  });

  test.each([201, 401, 500, 503])(
    'rejects an answer with status %i',
    async (status) => {
      fetchMock.mockResolvedValue(
        Response.json({ devices: 0, sent: 0 }, { status }),
      );

      await expect(ringer.ringPhones(request)).rejects.toThrow(
        `API answered ${status}`,
      );
    },
  );

  test('rejects an answer that is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>oops</html>'));

    await expect(ringer.ringPhones(request)).rejects.toThrow();
  });

  test('rejects an answer that does not say what was rung', async () => {
    fetchMock.mockResolvedValue(Response.json({ devices: -1 }));

    await expect(ringer.ringPhones(request)).rejects.toThrow(
      'does not match the ring phones schema',
    );
  });
});
