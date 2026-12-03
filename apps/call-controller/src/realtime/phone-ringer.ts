import {
  type RingPhonesRequest,
  type RingPhonesResponse,
  RingPhonesResponseSchema,
} from '@repo/dto';

/*
 * Asking the API to ring the phones of users who were just offered a call
 * (`POST /internal/phones/ring`). Only the API knows a user's devices and
 * holds what sends a push; the controller hands it the offer and the users,
 * and never sees a device or its token.
 */

/**
 * The API answers only once its pushes have settled, and it gives each push
 * a few seconds at most. The wait here must be longer than that, or a slow
 * push service reads as a failure to ask. Nothing waits for the answer, so
 * its length costs only an open request.
 */
export const RING_PHONES_TIMEOUT_MS = 15_000;

export interface PhoneRinger {
  /**
   * Ask the API to ring these users' phones with the offer. Resolves to what
   * the API tried and sent; rejects when it could not be asked or did not
   * answer as agreed (no answer in time, a status other than 200, a body
   * that does not parse).
   */
  ringPhones(request: RingPhonesRequest): Promise<RingPhonesResponse>;
}

export function createPhoneRinger(deps: {
  internalApi: { url: string; token: string };
}): PhoneRinger {
  return {
    async ringPhones(request) {
      const response = await fetch(
        `${deps.internalApi.url}/internal/phones/ring`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${deps.internalApi.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(RING_PHONES_TIMEOUT_MS),
        },
      );
      if (response.status !== 200) {
        throw new Error(`API answered ${response.status}`);
      }

      const parsed = RingPhonesResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error('API answer does not match the ring phones schema');
      }
      return parsed.data;
    },
  };
}
