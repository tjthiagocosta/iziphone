import { API_URL } from './addresses';
import { expect, test } from './app';

test('a signed-out browser reads where the API is, without being sent to sign in', async ({
  page,
  context,
}) => {
  await context.clearCookies();

  const response = await page.goto('/.well-known/iziphone');

  expect(response?.status()).toBe(200);
  expect(response?.request().redirectedFrom()).toBeNull();
  expect(new URL(page.url()).pathname).toBe('/.well-known/iziphone');
  expect(response?.headers()['content-type']).toContain('application/json');
  // The address this web app calls the API on, and nothing else.
  expect(await response?.json()).toEqual({ apiUrl: API_URL });
});
