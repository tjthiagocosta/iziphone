/*
 * A stand-in for the call controller's realtime side: a Socket.IO server the
 * softphone connects to, which says what a test tells it to and keeps what
 * the softphone said. It takes any token, so no secret is involved.
 *
 * The controller's HTTP routes (`/api/voice/...`) are not here; the page's
 * requests to them are answered by `fakes/api.ts`.
 */

import { createServer, type Server as HttpServer } from 'node:http';
import type { ClientToServerEvents, ServerToClientEvents } from '@repo/dto';
import { Server } from 'socket.io';
import { CALL_CONTROLLER_PORT, WEB_URL } from '../addresses';

/** Something a softphone sent, such as `call_reject`. */
export interface ReceivedEvent {
  event: string;
  args: unknown[];
}

export class FakeCallController {
  /** What the softphones sent since the last `reset`, oldest first. */
  readonly received: ReceivedEvent[] = [];

  private constructor(
    private readonly http: HttpServer,
    private readonly io: Server<ClientToServerEvents, ServerToClientEvents>,
  ) {
    io.on('connection', (socket) => {
      socket.onAny((event: string, ...args: unknown[]) => {
        this.received.push({ event, args });
      });
    });
  }

  static async listen(): Promise<FakeCallController> {
    const http = createServer();
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(http, {
      cors: { origin: WEB_URL },
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(CALL_CONTROLLER_PORT, '127.0.0.1', resolve);
    });
    return new FakeCallController(http, io);
  }

  /** How many softphones hold a socket open right now. */
  get softphones(): number {
    return this.io.of('/').sockets.size;
  }

  /** Says something to every connected softphone, as the controller would. */
  send<Event extends keyof ServerToClientEvents>(
    event: Event,
    ...args: Parameters<ServerToClientEvents[Event]>
  ): void {
    this.io.emit(event, ...args);
  }

  /** Drops the sockets and the record a previous test left behind. */
  reset(): void {
    this.io.disconnectSockets(true);
    this.received.length = 0;
  }

  async close(): Promise<void> {
    await this.io.close();
    this.http.closeAllConnections();
  }
}
