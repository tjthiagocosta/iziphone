/*
 * Where a browser test run puts things. The ports stay clear of a developer's
 * stack (3000 to 3002), so both can run at once. Two runs at once (two
 * checkouts, say) need different ports: `E2E_PORT_BASE=3310` moves this one
 * to 3310, 3311 and 3312.
 *
 * Nothing listens on the API's address: the page's requests to it are
 * answered inside the browser (`fakes/api.ts`). The call controller's address
 * is a real Socket.IO server (`fakes/call-controller.ts`), because the app
 * holds a socket open to it.
 */

function portBase(value: string | undefined): number {
  if (value === undefined || value === '') {
    return 3210;
  }
  const base = Number(value);
  if (!Number.isInteger(base) || base < 1024 || base > 65_533) {
    throw new Error(
      `E2E_PORT_BASE must be a port between 1024 and 65533, not "${value}".`,
    );
  }
  return base;
}

const PORT_BASE = portBase(process.env.E2E_PORT_BASE);

export const WEB_PORT = PORT_BASE;
export const WEB_URL = `http://localhost:${WEB_PORT}`;

export const API_URL = `http://127.0.0.1:${PORT_BASE + 1}`;

export const CALL_CONTROLLER_PORT = PORT_BASE + 2;
export const CALL_CONTROLLER_URL = `http://127.0.0.1:${CALL_CONTROLLER_PORT}`;
