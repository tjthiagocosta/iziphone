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
import { Server, type Socket } from 'socket.io';
import { CALL_CONTROLLER_PORT, WEB_URL } from '../addresses';

const SOFTPHONE_CONNECTS_WITHIN_MS = 5_000;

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

  /**
   * Says something to every connected softphone, as the controller would,
   * once there is one to hear it: a page shows its softphone as online when
   * Twilio's device registered, which says nothing about this socket.
   */
  async send<Event extends keyof ServerToClientEvents>(
    event: Event,
    ...args: Parameters<ServerToClientEvents[Event]>
  ): Promise<void> {
    const giveUpAt = Date.now() + SOFTPHONE_CONNECTS_WITHIN_MS;
    while (this.softphones === 0) {
      if (Date.now() > giveUpAt) {
        throw new Error(
          `No softphone connected to the fake call controller, so nobody would hear "${event}".`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    this.io.emit(event, ...args);
  }

  /**
   * Cuts every softphone's connection as a network drop would, and waits
   * for them to come back by themselves, as Socket.IO clients do after a
   * drop.
   */
  async dropConnections(): Promise<void> {
    await this.dropAndAwaitReturn((socket) => socket.conn.close());
  }

  /**
   * Disconnects every softphone the way the controller does when a socket's
   * token runs out, or when it shuts down, and waits for them to come back.
   * Socket.IO clients take a disconnect the server asked for as final, so
   * coming back is the page's own doing.
   */
  async disconnectAsTokensRunOut(): Promise<void> {
    await this.dropAndAwaitReturn((socket) => socket.disconnect(true));
  }

  private async dropAndAwaitReturn(
    drop: (socket: Socket<ClientToServerEvents, ServerToClientEvents>) => void,
  ): Promise<void> {
    const dropped = [...this.io.of('/').sockets.values()];
    for (const socket of dropped) {
      drop(socket);
    }
    const giveUpAt = Date.now() + SOFTPHONE_CONNECTS_WITHIN_MS;
    const isBack = () =>
      [...this.io.of('/').sockets.keys()].some(
        (id) => !dropped.some((socket) => socket.id === id),
      );
    while (!isBack()) {
      if (Date.now() > giveUpAt) {
        throw new Error('No softphone connected again after the drop.');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** How many times the softphones sent `event` since the last `reset`. */
  timesReceived(event: string): number {
    return this.received.filter((received) => received.event === event).length;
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
