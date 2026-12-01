/*
 * The messages of one open thread: the first load, paging back, and keeping
 * what is on screen current. The call controller pushes a notice when the
 * conversation changes, which the hook turns into a `refresh`; the interval
 * below is what catches a notice that never arrived. The hook that owns a
 * session wires it to React and to the page, so everything here runs and is
 * tested without a browser.
 */

import type {
  Message,
  MessageConversation,
  MessageListResponse,
} from '@repo/dto';
import { canPassByRetrying, retryDelay } from '../api/retry';
import {
  mergeNewestPage,
  NO_MESSAGES,
  prependOlderPage,
} from './message-pages';

/**
 * How long a visible thread waits after one answer before it asks again. It is
 * the safety net under the notice the controller sends, not how a message
 * arrives: a message from the contact is pushed and read within the second,
 * and this catches the notice that was lost. It is also what shows a colleague
 * sending on the same line, which is not pushed until the carrier reports on
 * it.
 *
 * A refresh on the interval is one request, so an open thread costs one a
 * minute, however often the agent switches tabs. The API allows 100 a minute
 * per client IP and an office usually shares one: ten agents who each keep a
 * thread open spend 10 of them here, which leaves room for the inbox (one a
 * minute where one is open), for the reads the notices cause, and for the
 * requests people make by working.
 */
export const REFRESH_MS = 60_000;

/**
 * How long a refresh may stay unanswered before the thread asks again. Long
 * enough that a slow answer is waited for rather than raced, short enough
 * that a request which never settles does not leave the thread stale for
 * good. It is its own number rather than a multiple of the interval, which
 * relaxed when the push took over arrival: how long to wait on a request that
 * may never answer did not change with it.
 */
export const UNANSWERED_MS = 60_000;

export interface MessageThreadState {
  /** The thread this is the state of, so a view never shows another one's. */
  conversationId: string;
  conversation: MessageConversation | null;
  /** Oldest first, the order a thread is read in. */
  messages: readonly Message[];
  hasMore: boolean;
  /**
   * A load is under way: the first one, or one tried again after it failed. A
   * refresh never shows as loading.
   */
  isLoading: boolean;
  error: Error | null;
  /**
   * How many times the thread gave up what was loaded and started over from
   * its newest page. The reader's place was in what is gone, so each one is a
   * fresh open to a view.
   */
  restarts: number;
}

/**
 * What to show for `conversationId`. Between a new id and its session's first
 * report, the state a view still holds is the previous thread's: it is never
 * shown under this one, which is loading instead.
 */
export function shownThread(
  state: MessageThreadState | null,
  conversationId: string | null,
): Omit<MessageThreadState, 'conversationId'> {
  if (state && state.conversationId === conversationId) {
    return state;
  }

  return {
    conversation: null,
    messages: NO_MESSAGES.messages,
    hasMore: NO_MESSAGES.hasMore,
    isLoading: conversationId !== null,
    error: null,
    restarts: 0,
  };
}

export interface MessageThreadDeps {
  fetchConversation(conversationId: string): Promise<MessageConversation>;
  /** Newest first; `beforeMessageId` pages back in time. */
  fetchMessages(
    conversationId: string,
    query?: { beforeMessageId: string },
  ): Promise<MessageListResponse>;
  markRead(conversationId: string): Promise<void>;
  /** Whether the agent can see the page at all. */
  isVisible(): boolean;
  /** Calls `listener` when the page is shown or hidden; returns the unsubscribe. */
  onVisibilityChange(listener: () => void): () => void;
}

export class MessageThreadSession {
  private state: MessageThreadState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopWatching: (() => void) | null = null;
  private disposed = false;
  /** Counts refreshes; the newest one asked is the one that times the next. */
  private refreshes = 0;
  /**
   * The newest refresh whose answer is on screen. An answer that a later one
   * overtook is dropped; one that is merely slow is still used.
   */
  private applied = 0;
  /** The same for the header, which only some refreshes read again. */
  private headerReads = 0;
  /**
   * When the thread is next due to ask. Kept apart from the timer because a
   * hidden page has no timer, and picks up from here when it is shown.
   */
  private dueAt = 0;
  /**
   * The thread holds inbound messages the server still counts as unread.
   * They are marked read once the agent can see them, which is not the same
   * moment they are loaded: a page can be hidden when an answer lands.
   */
  private unread = false;
  /**
   * The thread was told it changed at a moment it could not read: the page was
   * hidden, or the first load had not answered yet and its answer can be older
   * than what the notice was about. It reads as soon as it can rather than
   * waiting out the rest of the interval, which is a minute long precisely
   * because a notice usually arrives first.
   */
  private missedChange = false;
  /** First loads that failed in a row, each in a way that can pass. */
  private failedLoads = 0;
  /**
   * The first load failed in a way that can pass, such as a spent rate limit
   * or a restarting API, and is tried again at `dueAt`. One that cannot pass,
   * a thread that is not there or not this agent's, is not.
   */
  private loadDue = false;

  constructor(
    private readonly conversationId: string,
    private readonly deps: MessageThreadDeps,
    private readonly onChange: (state: MessageThreadState) => void,
  ) {
    this.state = { conversationId, ...shownThread(null, conversationId) };
  }

  /** Loads the thread, then keeps it current while the page is visible. */
  start(): void {
    this.onChange(this.state);

    this.stopWatching = this.deps.onVisibilityChange(() => {
      if (this.deps.isVisible()) {
        this.resume();
      } else {
        this.clearTimer();
      }
    });

    void this.load();
  }

  /**
   * Reads the thread again because it changed: the agent sent something, or
   * the controller said somebody else did. A send, stored or refused, changes
   * the messages and can change whether the composer may send at all, so this
   * reads the header too.
   *
   * A hidden page reads nothing, and remembers instead: the notice is the only
   * one there will be, so dropping it would leave the thread as stale as if it
   * had never come.
   */
  async refresh(): Promise<void> {
    if (!this.deps.isVisible()) {
      this.missedChange = true;
      return;
    }

    if (!this.state.conversation) {
      if (this.state.isLoading) {
        this.missedChange = true;
        return;
      }

      // Nothing loaded and nothing on its way: the load failed and the thread
      // is showing that instead of messages. The notice is the reason to try it
      // again, and the only prompt there will be.
      this.missedChange = false;
      await this.load();
      return;
    }

    await this.readNewest({ header: true });
  }

  async loadOlder(): Promise<void> {
    const oldest = this.state.messages[0];
    if (this.disposed || !oldest || !this.state.hasMore) {
      return;
    }

    try {
      const page = await this.deps.fetchMessages(this.conversationId, {
        beforeMessageId: oldest.id,
      });
      if (this.disposed) {
        return;
      }

      const thread = prependOlderPage(this.state, page, oldest.id);
      if (thread !== this.state) {
        this.update({
          messages: thread.messages,
          hasMore: thread.hasMore,
          error: null,
        });
      }
    } catch (cause) {
      this.update({
        error:
          cause instanceof Error
            ? cause
            : new Error('Failed to load older messages'),
      });
    }
  }

  /** Stops asking; an answer still on its way is ignored when it lands. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.stopWatching?.();
    this.stopWatching = null;
  }

  private async load(): Promise<void> {
    if (this.disposed) {
      return;
    }

    // Whatever asked for this load, it is the one a waiting retry was for.
    this.loadDue = false;
    this.clearTimer();

    // Says a load is out, which the first one inherited from the initial state
    // and a retry has to declare: it is what tells a second notice that this
    // thread is already being loaded, so two answers cannot race to be the
    // one on screen.
    if (!this.state.isLoading) {
      this.update({ isLoading: true });
    }

    try {
      const [conversation, page] = await Promise.all([
        this.deps.fetchConversation(this.conversationId),
        this.deps.fetchMessages(this.conversationId),
      ]);
      if (this.disposed) {
        return;
      }

      this.failedLoads = 0;
      const { thread } = mergeNewestPage(NO_MESSAGES, page);
      this.update({
        conversation,
        messages: thread.messages,
        hasMore: thread.hasMore,
        // A load that answers is the end of whatever a previous one reported.
        error: null,
      });
      // The interval runs from this answer, whatever marking it read takes.
      this.schedule();

      this.unread = conversation.unreadCount > 0;

      // A notice that landed while this load was out is about something the
      // load may have been too early to see, so it is read now — before the
      // thread is marked read, which is allowed to fail and would otherwise
      // take the read with it. A hidden page keeps the notice for when it is
      // shown instead.
      if (this.missedChange && this.deps.isVisible()) {
        this.missedChange = false;
        await this.readNewest({ header: true });
      }

      await this.markReadIfSeen();
    } catch (cause) {
      this.update({
        error:
          cause instanceof Error ? cause : new Error('Failed to fetch thread'),
      });
      // Only a thread that is still not on screen: what fails after the
      // answer, marking it read, is retried with the next refresh.
      if (!this.state.conversation && canPassByRetrying(cause)) {
        this.failedLoads += 1;
        this.loadDue = true;
        this.dueAt = Date.now() + retryDelay(this.failedLoads, cause);
        this.arm();
      }
    } finally {
      this.update({ isLoading: false });
    }
  }

  /**
   * The agent is back. The interval carries on instead of starting over: a
   * refresh that is overdue happens at once, one that is not waits out the
   * rest, so going back and forth between tabs asks no more often than a
   * thread that stayed visible. What landed while the page was hidden is
   * read now either way.
   *
   * A change the thread was told about while hidden is read now, whatever the
   * interval has left — unless the thread has not loaded yet, in which case
   * the load still out is what reads it, and the flag has to survive until
   * then.
   */
  private resume(): void {
    if (!this.state.conversation) {
      // Nothing loaded. A load still on its way reads what it was told about
      // when its answer lands; one that failed is tried again here, because the
      // notice waiting says there is something to see. Without a notice, a
      // failed load waiting to be tried again carries on waiting, or is tried
      // at once when its time came while the page was hidden.
      if (!this.state.isLoading && this.missedChange) {
        this.missedChange = false;
        void this.load();
      } else if (this.loadDue) {
        this.arm();
      }
      return;
    }

    const missed = this.missedChange;
    this.missedChange = false;

    if (missed || Date.now() >= this.dueAt) {
      void this.readNewest({ header: missed });
      return;
    }

    void this.markReadIfSeen().catch(() => {
      // Still unread on the server; the next refresh tries again.
    });
    this.arm();
  }

  /**
   * Reads the newest page again and folds it into what is loaded, without a
   * loading state and without an error: a refresh that fails leaves the last
   * good messages on screen, and the next one asks again.
   *
   * A thread that never loaded has nothing to keep current, and a hidden page
   * does not ask.
   */
  private async readNewest({ header = false } = {}): Promise<void> {
    if (this.disposed || !this.state.conversation || !this.deps.isVisible()) {
      return;
    }

    // The next refresh is timed from this one's answer, so a slow answer
    // cannot pile requests up behind it. Until then the timer stands guard:
    // a request that never settles would otherwise be the last one made.
    this.schedule(UNANSWERED_MS);
    const request = ++this.refreshes;

    let page: MessageListResponse | null = null;
    try {
      page = await this.deps.fetchMessages(this.conversationId);
    } catch {
      // Deliberately silent; see above.
    }
    if (this.disposed) {
      return;
    }

    let inbound = false;
    if (page && request > this.applied) {
      this.applied = request;
      const { thread, arrived, restarted } = mergeNewestPage(this.state, page);
      // An error on screen is about something older than this answer.
      if (thread !== this.state || this.state.error) {
        this.update({
          messages: thread.messages,
          hasMore: thread.hasMore,
          error: null,
          restarts: this.state.restarts + (restarted ? 1 : 0),
        });
      }

      inbound = arrived.some((message) => message.direction === 'INBOUND');
      if (inbound) {
        this.unread = true;
      }
    }

    if (header || inbound) {
      await this.refreshConversation();
    }

    await this.markReadIfSeen().catch(() => {
      // Still unread on the server; the next refresh tries again.
    });

    if (request === this.refreshes) {
      this.schedule();
    }
  }

  /**
   * An inbound message is what changes the rest of the thread: the contact
   * opting out (or back in) arrives as one, and decides whether the composer
   * may send. Read then and after the agent sent something, so a refresh that
   * finds nothing stays at one request.
   */
  private async refreshConversation(): Promise<void> {
    const request = ++this.headerReads;

    try {
      const conversation = await this.deps.fetchConversation(
        this.conversationId,
      );
      if (request === this.headerReads) {
        this.update({ conversation });
      }
    } catch {
      // The header on screen is still the last good one.
    }
  }

  /**
   * Marks the thread read when it has unread messages and the agent can see
   * them. Messages that landed while the page was hidden wait here until it
   * is shown again.
   */
  private async markReadIfSeen(): Promise<void> {
    if (this.disposed || !this.unread || !this.deps.isVisible()) {
      return;
    }

    // Cleared before the request rather than after it, so a message that
    // arrives while it is in flight asks for another one.
    this.unread = false;
    try {
      await this.deps.markRead(this.conversationId);
    } catch (cause) {
      this.unread = true;
      throw cause;
    }
  }

  private schedule(delay = REFRESH_MS): void {
    this.dueAt = Date.now() + delay;
    this.arm();
  }

  /**
   * Times what is due next: a refresh of a thread on screen, or another try
   * at a first load that failed. A hidden page has neither.
   */
  private arm(): void {
    this.clearTimer();
    if (this.disposed || !this.deps.isVisible()) {
      return;
    }
    const due = this.state.conversation
      ? () => this.readNewest()
      : this.loadDue
        ? () => this.load()
        : null;
    if (!due) {
      return;
    }

    this.timer = setTimeout(
      () => {
        this.timer = null;
        void due();
      },
      Math.max(0, this.dueAt - Date.now()),
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private update(patch: Partial<MessageThreadState>): void {
    if (this.disposed) {
      return;
    }
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }
}
