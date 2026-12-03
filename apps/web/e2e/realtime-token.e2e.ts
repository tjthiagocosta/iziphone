import {
  AuthTokenResponseSchema,
  RingingOffersResponseSchema,
} from '@repo/dto';
import { department, expect, ok, test } from './app';

/*
 * The socket to the call controller lives on a realtime token that lasts
 * minutes. The softphone renews it halfway through its life, tries again
 * every 30 seconds after a renewal that failed, and connects again by itself
 * when the controller drops the socket because its token ran out.
 */

/** A token good for two seconds, so that halfway is one second away. */
const shortLivedToken = ok(AuthTokenResponseSchema, {
  token: 'realtime-token',
  expiresInSeconds: 2,
});

test('the softphone renews its token halfway through its life, and again on the new one', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer('GET /api/auth/jwt-token', shortLivedToken);
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();

  await expect.poll(() => callController.timesReceived('auth:refresh')).toBe(1);
  expect(callController.received).toContainEqual({
    event: 'auth:refresh',
    args: [{ token: 'realtime-token' }],
  });

  await callController.send('auth:refreshed', { success: true });

  await expect.poll(() => callController.timesReceived('auth:refresh')).toBe(2);
});

test('a renewal the controller refused is tried again 30 seconds later', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  await page.clock.install();
  api.answer('GET /api/auth/jwt-token', shortLivedToken);
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  await expect.poll(() => callController.timesReceived('auth:refresh')).toBe(1);

  await callController.send('auth:refreshed', {
    success: false,
    error: 'Invalid token',
  });

  // Well short of the 30 s wait: no renewal yet.
  await page.clock.runFor(25_000);
  expect(callController.timesReceived('auth:refresh')).toBe(1);
  await expect
    .poll(async () => {
      await page.clock.runFor(1_000);
      return callController.timesReceived('auth:refresh');
    })
    .toBe(2);
});

test('a socket the controller dropped when its token ran out connects again, and reads back what rings', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  // Nothing rang when the socket first connected.
  await expect.poll(() => api.timesAsked('GET /api/voice/offers')).toBe(1);
  await expect(page.getByRole('alertdialog')).toBeHidden();
  // A call began ringing while the socket was gone.
  api.answer(
    'GET /api/voice/offers',
    ok(RingingOffersResponseSchema, {
      offers: [
        {
          conversationUuid: 'CA-incoming-1',
          from: '+15550100123',
          to: department.line,
        },
      ],
    }),
  );

  await callController.disconnectAsTokensRunOut();

  await expect(page.getByRole('alertdialog')).toContainText('(555) 010-0123');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
});
