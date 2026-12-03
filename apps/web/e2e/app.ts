/*
 * The stage every browser test starts on: an agent signed in at their desk,
 * with nothing in the inbox and a softphone that registers. A test changes
 * what it is about (`api.answer(...)`, `controller.send(...)`,
 * `softphone.…`, or `signInAsAdmin(api)` for the admin console) and then
 * opens a page.
 *
 * Import `test` and `expect` from here, not from `@playwright/test`.
 */

import { test as base, expect, type Page } from '@playwright/test';
import {
  AnswerOfferResponseSchema,
  AuthMeResponseSchema,
  AuthTokenResponseSchema,
  AvailabilityLookupResponseSchema,
  CallListResponseSchema,
  ContactListResponseSchema,
  MessageConversationListResponseSchema,
  MessageSendersResponseSchema,
  MessageUnreadSummarySchema,
  OutboundCallLinesResponseSchema,
  OwnAvailabilityResponseSchema,
  RingingOffersResponseSchema,
  TeammatesResponseSchema,
  UserDepartmentsResponseSchema,
  VoiceTokenResponseSchema,
} from '@repo/dto';
import { FakeApi, ok } from './fakes/api';
import { FakeCallController } from './fakes/call-controller';

/** The agent at the desk. */
export const agent = {
  id: 'user-avery',
  email: 'avery@example.com',
  name: 'Avery Stone',
};

/** The administrator, for a test of the admin console: see `signInAsAdmin`. */
export const admin = {
  id: 'user-morgan',
  email: 'morgan@example.com',
  name: 'Morgan Reed',
};

/**
 * Makes the person signed in the administrator instead of the agent, for a
 * test of the admin console. Call it before opening a page.
 */
export function signInAsAdmin(api: FakeApi): void {
  api.answer(
    'GET /api/auth/me',
    ok(AuthMeResponseSchema, {
      user: { ...admin, role: 'ADMIN', emailVerified: true },
    }),
  );
}

/** The department the agent answers for, and its line. */
export const department = {
  id: 'department-support',
  name: 'Support',
  line: '+15550100111',
};

/** What the softphone in the page is doing, and what Twilio does to it. */
export class Softphone {
  constructor(private readonly page: Page) {}

  /** The status dot in the navbar, by what it says. */
  status(
    label:
      | 'Online - Ready to receive calls'
      | 'Connecting...'
      | `Do not disturb - Calls will not ring here ${string}`,
  ) {
    return this.page.getByRole('button', { name: label });
  }

  /**
   * The hold button of the call bar. The bar is there from the moment the
   * call is answered; hold is only enabled once the call is connected.
   */
  get hold() {
    return this.page.getByRole('button', { name: 'Hold' });
  }

  /** Every device the app has created so far, the replaced ones included. */
  devicesCreated(): Promise<number> {
    return this.page.evaluate(() => window.fakeVoice?.devices.length ?? 0);
  }

  /** The calls the softphone has placed itself, on any device, ended or not. */
  callsPlaced(): Promise<number> {
    return this.page.evaluate(
      () =>
        window.fakeVoice?.devices.flatMap((device) => device.calls).length ?? 0,
    );
  }

  /** The devices the app has created and not destroyed. */
  devicesInUse(): Promise<number> {
    return this.page.evaluate(
      () =>
        window.fakeVoice?.devices.filter((device) => !device.destroyed)
          .length ?? 0,
    );
  }

  /**
   * From the next page load on, a device's registration never finishes and
   * reports no error. Call it before opening a page.
   */
  async registrationHangs(): Promise<void> {
    await this.page.addInitScript(() => {
      window.fakeVoice = { devices: [], registration: 'hangs' };
    });
  }

  /** Registrations finish again, for the devices created from now on. */
  async registrationCompletes(): Promise<void> {
    await this.page.evaluate(() => {
      if (window.fakeVoice) window.fakeVoice.registration = 'completes';
    });
  }

  /** Twilio stops accepting the current device's token. */
  async refuseToken(): Promise<void> {
    await this.page.evaluate(() => {
      const device = window.fakeVoice?.devices.at(-1);
      if (!device) {
        throw new Error(
          'The softphone has no device yet. Wait for it to be online first.',
        );
      }
      device.refuseToken();
    });
  }

  /**
   * What the softphone told Twilio on the latest call it placed itself: a
   * dial, or the call that joins one it answered from an offer.
   */
  placedCall(): Promise<Record<string, string> | null> {
    return this.page.evaluate(
      () =>
        window.fakeVoice?.devices.flatMap((device) => device.calls).at(-1)
          ?.parameters ?? null,
    );
  }

  /**
   * Twilio connects the call the softphone placed, as it does once the
   * controller has said what the call joins. The leg has its SID from then.
   */
  async placedCallConnects(callSid: string): Promise<void> {
    await this.page.evaluate((sid) => {
      const call = window.fakeVoice?.devices
        .flatMap((device) => device.calls)
        .at(-1);
      if (!call) {
        throw new Error(
          'The softphone has placed no call for Twilio to connect.',
        );
      }
      call.connectAs(sid);
    }, callSid);
  }

  /**
   * Twilio reports an error on the device that does not cost it its
   * registration, as it does with the errors of a call or of its signalling.
   */
  async reportError(): Promise<void> {
    await this.page.evaluate(() => {
      const device = window.fakeVoice?.devices.at(-1);
      if (!device) {
        throw new Error(
          'The softphone has no device yet. Wait for it to be online first.',
        );
      }
      device.reportError();
    });
  }

  /** The touch tones the softphone sent on its latest call, oldest first. */
  digitsSent(): Promise<string[]> {
    return this.page.evaluate(
      () =>
        window.fakeVoice?.devices.flatMap((device) => device.calls).at(-1)
          ?.digitsSent ?? [],
    );
  }

  /**
   * The other side hangs up the call of this leg, which need not be the
   * latest: with a call set aside, the softphone carries two.
   */
  async hangUpFromTheOtherSide(callSid: string): Promise<void> {
    await this.page.evaluate((sid) => {
      const call = window.fakeVoice?.devices
        .flatMap((device) => device.calls)
        .find((placed) => placed.parameters.CallSID === sid);
      if (!call) {
        throw new Error(`The softphone has no call ${sid} to hang up.`);
      }
      call.disconnect();
    }, callSid);
  }

  /** The other side hangs up the call the softphone is on. */
  async otherSideHangsUp(): Promise<void> {
    await this.page.evaluate(() => {
      const call = window.fakeVoice?.devices
        .flatMap((device) => device.calls)
        .at(-1);
      if (!call) {
        throw new Error('The softphone has no call for anyone to hang up.');
      }
      call.disconnect();
    });
  }
}

/**
 * Where the softphone asks the controller for a call it was offered, when
 * the agent presses Answer. Nothing rings the device for any call: the
 * softphone joins the call by placing its own on the grant it is given.
 */
export function answerRoute(conversationUuid: string): string {
  return `POST /api/voice/offers/${conversationUuid}/answer`;
}

/** The controller's answer that the call offered is the agent's to join. */
export const answerGranted = ok(AnswerOfferResponseSchema, {
  outcome: 'granted',
  grant: 'an-answer-grant',
  expiresInSeconds: 10,
});

/** The department list as the API answers it when it can. */
export const departmentsLoaded = ok(UserDepartmentsResponseSchema, {
  departments: [
    {
      id: department.id,
      name: department.name,
      color: 'bg-blue-500',
      phoneNumbers: [
        { number: department.line, isDefault: true, label: 'Main line' },
      ],
    },
  ],
});

function answerAsSignedInAgent(api: FakeApi): void {
  api.answer(
    'GET /api/auth/me',
    ok(AuthMeResponseSchema, {
      user: { ...agent, role: 'AGENT', emailVerified: true },
    }),
  );
  api.answer(
    'GET /api/auth/jwt-token',
    ok(AuthTokenResponseSchema, {
      token: 'realtime-token',
      expiresInSeconds: 600,
    }),
  );
  api.answer('GET /api/user/departments', departmentsLoaded);
  api.answer(
    'GET /api/user/teammates',
    ok(TeammatesResponseSchema, { teammates: [] }),
  );
  api.answer(
    'GET /api/user/call-lines',
    ok(OutboundCallLinesResponseSchema, {
      lines: [
        {
          id: 'line-support',
          phoneNumber: department.line,
          label: 'Main line',
          ownerType: 'department',
          ownerId: department.id,
          ownerName: department.name,
          isPrimary: true,
        },
      ],
    }),
  );
  api.answer(
    'GET /api/user/message-senders',
    ok(MessageSendersResponseSchema, { senders: [] }),
  );
  api.answer(
    'GET /api/user/message-conversations',
    ok(MessageConversationListResponseSchema, {
      conversations: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 0,
    }),
  );
  api.answer(
    'GET /api/user/message-conversations/unread',
    ok(MessageUnreadSummarySchema, { unreadConversations: 0 }),
  );
  api.answer(
    'GET /api/calls',
    ok(CallListResponseSchema, { calls: [], total: 0, limit: 20, offset: 0 }),
  );
  // The call bar looks the other party up by their number.
  api.answer(
    'GET /api/user/contacts',
    ok(ContactListResponseSchema, {
      contacts: [],
      total: 0,
      page: 1,
      limit: 50,
      totalPages: 0,
    }),
  );
  api.answer(
    'GET /api/voice/jwt',
    ok(VoiceTokenResponseSchema, {
      jwt: 'voice-token',
      identity: agent.id,
      provider: 'twilio',
    }),
  );
  api.answer(
    'GET /api/voice/availability/me',
    ok(OwnAvailabilityResponseSchema, {
      availability: { userId: agent.id, state: 'available', revision: 1 },
      doNotDisturb: false,
      doNotDisturbUntil: null,
    }),
  );
  api.answer(
    'GET /api/voice/availability',
    ok(AvailabilityLookupResponseSchema, { users: [] }),
  );
  // Asked every time the socket connects: nothing is ringing.
  api.answer(
    'GET /api/voice/offers',
    ok(RingingOffersResponseSchema, { offers: [] }),
  );
}

interface TestFixtures {
  api: FakeApi;
  softphone: Softphone;
  /** Signs the browser in and puts the fake API under every page. */
  desk: undefined;
}

interface WorkerFixtures {
  callController: FakeCallController;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  callController: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function asks for from its first parameter, which has to be a destructuring pattern.
    async ({}, use) => {
      const callController = await FakeCallController.listen();
      await use(callController);
      await callController.close();
    },
    { scope: 'worker' },
  ],

  api: async ({ page }, use) => {
    const api = new FakeApi();
    answerAsSignedInAgent(api);
    await api.serve(page);
    await use(api);
    expect(
      api.unanswered,
      'the page asked the API for something this test has no answer for',
    ).toEqual([]);
  },

  desk: [
    async ({ context, api: _api, callController }, use) => {
      callController.reset();
      // The route guard only checks that a session cookie is there; the fake
      // API answers "who am I" for whoever holds it.
      await context.addCookies([
        {
          name: 'iziphone.session_token',
          value: 'browser-test-session',
          domain: 'localhost',
          path: '/',
        },
      ]);
      await use(undefined);
    },
    { auto: true },
  ],

  softphone: async ({ page }, use) => {
    await use(new Softphone(page));
  },
});

export { failure, ok, picture, refusal } from './fakes/api';
export { expect };
