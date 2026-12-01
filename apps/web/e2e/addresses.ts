/*
 * Where a browser test run puts things. The ports stay clear of a developer's
 * stack (3000 to 3002), so both can run at once.
 *
 * Nothing listens on the API's address: the page's requests to it are
 * answered inside the browser (`fakes/api.ts`). The call controller's address
 * is a real Socket.IO server (`fakes/call-controller.ts`), because the app
 * holds a socket open to it.
 */

export const WEB_PORT = 3210;
export const WEB_URL = `http://localhost:${WEB_PORT}`;

export const API_URL = 'http://127.0.0.1:3211';

export const CALL_CONTROLLER_PORT = 3212;
export const CALL_CONTROLLER_URL = `http://127.0.0.1:${CALL_CONTROLLER_PORT}`;
