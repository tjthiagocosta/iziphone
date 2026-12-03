import type { CachedRouting, CachedRoutingSettings } from '@repo/events';
import { describe, expect, test } from 'vitest';
import {
  allowsCallWaiting,
  chooseVoicemailGreeting,
  type GreetingProbeOutcome,
  planInboundCall,
  usableGreetingUrl,
  VOICEMAIL_REASONS,
  type VoicemailReason,
  voicemailGreeting,
} from './inbound-plan.js';

const settings: CachedRoutingSettings = {
  timezone: 'UTC',
  is24Hours: true,
  openHoursRoutingType: 'SIMULTANEOUS',
  ringDuration: 25,
  closedHoursRoutingType: 'VOICEMAIL',
  closedHoursExternalNumber: null,
  voicemailGreetingUrl: null,
  businessHours: [],
  holidays: [],
};

const closedSettings: CachedRoutingSettings = {
  ...settings,
  is24Hours: false,
  businessHours: [],
};

const department: CachedRouting = {
  type: 'DEPARTMENT',
  departmentId: 'dept-1',
  departmentName: 'Support',
  userIds: ['user-b', 'user-a', 'user-c'],
  orderedUsers: [
    { userId: 'user-c', order: 2 },
    { userId: 'user-a', order: 0 },
    { userId: 'user-b', order: 1 },
  ],
  settings,
  cachedAt: '2026-09-08T12:00:00.000Z',
};

const now = new Date('2026-09-09T14:30:00.000Z');

describe('planInboundCall', () => {
  test('a direct line rings its owner', () => {
    expect(
      planInboundCall(
        {
          type: 'USER',
          userId: 'user-1',
          userName: 'Alex Example',
          userIds: ['user-1'],
          cachedAt: '2026-09-08T12:00:00.000Z',
        },
        now,
      ),
    ).toEqual({
      action: 'ring',
      strategy: 'SIMULTANEOUS',
      userIds: ['user-1'],
      ringDuration: undefined,
      whenNobodyIsAvailable: 'user-unavailable',
    });
  });

  test('an open department rings everyone at once by default', () => {
    expect(planInboundCall(department, now)).toEqual({
      action: 'ring',
      strategy: 'SIMULTANEOUS',
      userIds: ['user-b', 'user-a', 'user-c'],
      ringDuration: 25,
      whenNobodyIsAvailable: 'no-agents',
    });
  });

  test('a fixed-order department rings users by their order', () => {
    const plan = planInboundCall(
      {
        ...department,
        settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
      },
      now,
    );

    expect(plan).toEqual({
      action: 'ring',
      strategy: 'FIXED_ORDER',
      userIds: ['user-a', 'user-b', 'user-c'],
      ringDuration: 25,
      whenNobodyIsAvailable: 'fixed-order-unavailable',
    });
  });

  test('a round-robin department rings in turn, by the rotation of its whole member order', () => {
    const plan = planInboundCall(
      {
        ...department,
        settings: { ...settings, openHoursRoutingType: 'ROUND_ROBIN' },
      },
      now,
    );

    expect(plan).toEqual({
      action: 'ring',
      strategy: 'ROUND_ROBIN',
      userIds: ['user-a', 'user-b', 'user-c'],
      rotation: {
        departmentId: 'dept-1',
        memberOrder: ['user-a', 'user-b', 'user-c'],
      },
      ringDuration: 25,
      whenNobodyIsAvailable: 'fixed-order-unavailable',
    });
  });

  test('a round-robin entry without its department rings from the first member, as a fixed order', () => {
    expect(
      planInboundCall(
        {
          ...department,
          departmentId: undefined,
          settings: { ...settings, openHoursRoutingType: 'ROUND_ROBIN' },
        },
        now,
      ),
    ).toEqual({
      action: 'ring',
      strategy: 'FIXED_ORDER',
      userIds: ['user-a', 'user-b', 'user-c'],
      ringDuration: 25,
      whenNobodyIsAvailable: 'fixed-order-unavailable',
    });
  });

  test('a longest-idle department rings in turn, its members given in member order for ties', () => {
    expect(
      planInboundCall(
        {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'LONGEST_IDLE' },
        },
        now,
      ),
    ).toEqual({
      action: 'ring',
      strategy: 'LONGEST_IDLE',
      userIds: ['user-a', 'user-b', 'user-c'],
      ringDuration: 25,
      whenNobodyIsAvailable: 'fixed-order-unavailable',
    });
  });

  test('a closed department goes to voicemail', () => {
    expect(
      planInboundCall({ ...department, settings: closedSettings }, now),
    ).toEqual({ action: 'voicemail', reason: 'closed-hours' });
  });

  test('a closed department forwards when configured with an external number', () => {
    expect(
      planInboundCall(
        {
          ...department,
          settings: {
            ...closedSettings,
            closedHoursRoutingType: 'EXTERNAL_NUMBER',
            closedHoursExternalNumber: '+15555550199',
          },
        },
        now,
      ),
    ).toEqual({
      action: 'forward',
      phoneNumber: '+15555550199',
      ringDuration: 25,
    });
  });

  test('a holiday applies its own routing over the closed-hours default', () => {
    expect(
      planInboundCall(
        {
          ...department,
          settings: {
            ...settings,
            is24Hours: false,
            closedHoursRoutingType: 'VOICEMAIL',
            holidays: [
              {
                name: 'Inventory day',
                date: '2026-09-09T00:00:00.000Z',
                isRecurring: false,
                routingType: 'EXTERNAL_NUMBER',
                routingValue: '+15555550198',
              },
            ],
          },
        },
        now,
      ),
    ).toEqual({
      action: 'forward',
      phoneNumber: '+15555550198',
      ringDuration: 25,
    });
  });

  describe('a member an admin made inactive', () => {
    const withInactiveA: CachedRouting = {
      ...department,
      ringUserIds: ['user-b', 'user-c'],
    };

    test('is left out when everyone rings at once', () => {
      expect(planInboundCall(withInactiveA, now)).toMatchObject({
        action: 'ring',
        strategy: 'SIMULTANEOUS',
        userIds: ['user-b', 'user-c'],
      });
    });

    test('is skipped in a fixed order, which keeps its order for the rest', () => {
      expect(
        planInboundCall(
          {
            ...withInactiveA,
            settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
          },
          now,
        ),
      ).toMatchObject({
        action: 'ring',
        strategy: 'FIXED_ORDER',
        userIds: ['user-b', 'user-c'],
      });
    });

    test('is left out of a round robin, whose rotation still runs over every member', () => {
      expect(
        planInboundCall(
          {
            ...withInactiveA,
            settings: { ...settings, openHoursRoutingType: 'ROUND_ROBIN' },
          },
          now,
        ),
      ).toMatchObject({
        strategy: 'ROUND_ROBIN',
        userIds: ['user-b', 'user-c'],
        rotation: { memberOrder: ['user-a', 'user-b', 'user-c'] },
      });
    });

    test('is left out of a longest idle', () => {
      expect(
        planInboundCall(
          {
            ...withInactiveA,
            settings: { ...settings, openHoursRoutingType: 'LONGEST_IDLE' },
          },
          now,
        ),
      ).toMatchObject({
        strategy: 'LONGEST_IDLE',
        userIds: ['user-b', 'user-c'],
      });
    });

    test('with every member inactive, nobody is rung and the call takes the fallback of a department nobody can answer', () => {
      expect(planInboundCall({ ...department, ringUserIds: [] }, now)).toEqual({
        action: 'ring',
        strategy: 'SIMULTANEOUS',
        userIds: [],
        ringDuration: 25,
        whenNobodyIsAvailable: 'no-agents',
      });
      expect(
        planInboundCall(
          {
            ...department,
            ringUserIds: [],
            settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
          },
          now,
        ),
      ).toMatchObject({
        userIds: [],
        whenNobodyIsAvailable: 'fixed-order-unavailable',
      });
    });

    test('changes nothing about a closed department', () => {
      expect(
        planInboundCall(
          { ...department, ringUserIds: [], settings: closedSettings },
          now,
        ),
      ).toEqual({ action: 'voicemail', reason: 'closed-hours' });
    });
  });

  test('an entry written before activity existed rings every member', () => {
    expect(department.ringUserIds).toBeUndefined();
    expect(
      planInboundCall(
        {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
        now,
      ),
    ).toMatchObject({ userIds: ['user-a', 'user-b', 'user-c'] });
  });

  test('a department without settings rings everyone', () => {
    expect(
      planInboundCall({ ...department, settings: undefined }, now),
    ).toMatchObject({ action: 'ring', strategy: 'SIMULTANEOUS' });
  });
});

describe('voicemailGreeting', () => {
  test('every reason has a greeting', () => {
    expect(voicemailGreeting('closed-hours')).toMatch(/currently closed/);
    expect(voicemailGreeting('missing-routing')).toMatch(/not configured/);
    expect(voicemailGreeting('user-unavailable')).toMatch(/unavailable/);
  });

  test("a caller sent to a teammate's voicemail is only asked for a message", () => {
    expect(voicemailGreeting('teammate-voicemail')).toBe(
      'Please leave a message after the tone.',
    );
  });
});

describe('VOICEMAIL_REASONS', () => {
  test('lists every reason once, each with its greeting', () => {
    const every: VoicemailReason[] = [
      'missing-routing',
      'closed-hours',
      'closed-hours-external',
      'user-unavailable',
      'fixed-order-unavailable',
      'no-agents',
      'routing-timeout',
      'teammate-voicemail',
    ];

    expect([...VOICEMAIL_REASONS].sort()).toEqual([...every].sort());
    for (const reason of VOICEMAIL_REASONS) {
      expect(voicemailGreeting(reason)).toMatch(/leave a message/);
    }
  });
});

describe('usableGreetingUrl', () => {
  test('keeps an http or https URL', () => {
    expect(usableGreetingUrl('https://example.com/greeting.mp3')).toBe(
      'https://example.com/greeting.mp3',
    );
    expect(usableGreetingUrl('http://example.com/greeting.wav')).toBe(
      'http://example.com/greeting.wav',
    );
  });

  test('a routing entry without a greeting has none', () => {
    expect(usableGreetingUrl(null)).toBeUndefined();
    expect(usableGreetingUrl(undefined)).toBeUndefined();
    expect(usableGreetingUrl('')).toBeUndefined();
  });

  test('ignores anything Twilio could not be pointed at', () => {
    expect(usableGreetingUrl('greeting.mp3')).toBeUndefined();
    expect(usableGreetingUrl('/media/greeting.mp3')).toBeUndefined();
    expect(usableGreetingUrl('ftp://example.com/greeting.mp3')).toBeUndefined();
    expect(usableGreetingUrl('file:///srv/greeting.mp3')).toBeUndefined();
    expect(usableGreetingUrl('not a url')).toBeUndefined();
  });

  test('hands back a form that is safe to put in TwiML', () => {
    expect(usableGreetingUrl('  https://example.com/our greeting.mp3\n')).toBe(
      'https://example.com/our%20greeting.mp3',
    );
  });
});

describe('chooseVoicemailGreeting', () => {
  test('a custom recording confirmed reachable replaces the built-in greeting for every reason', () => {
    const url = 'https://example.com/greeting.mp3';

    expect(chooseVoicemailGreeting('closed-hours', url, 'reachable')).toEqual({
      kind: 'recording',
      url,
    });
    expect(
      chooseVoicemailGreeting('routing-timeout', url, 'reachable'),
    ).toEqual({ kind: 'recording', url });
  });

  test('without one the reason picks the spoken greeting', () => {
    expect(
      chooseVoicemailGreeting('closed-hours', undefined, undefined),
    ).toEqual({
      kind: 'spoken',
      text: voicemailGreeting('closed-hours'),
    });
    expect(
      chooseVoicemailGreeting('missing-routing', undefined, undefined),
    ).toEqual({
      kind: 'spoken',
      text: voicemailGreeting('missing-routing'),
    });
  });

  test('every unconfirmed probe outcome speaks the built-in greeting instead of the recording', () => {
    const url = 'https://example.com/greeting.mp3';
    const outcomes: Array<GreetingProbeOutcome | undefined> = [
      'unreachable',
      'not-audio',
      'timed-out',
      undefined,
    ];

    for (const outcome of outcomes) {
      expect(chooseVoicemailGreeting('closed-hours', url, outcome)).toEqual({
        kind: 'spoken',
        text: voicemailGreeting('closed-hours'),
      });
    }
  });
});

describe('allowsCallWaiting', () => {
  const directLine: CachedRouting = {
    type: 'USER',
    userId: 'user-1',
    userName: 'Alex Example',
    userIds: ['user-1'],
    cachedAt: '2026-09-08T12:00:00.000Z',
  };

  test("a user's own number follows the user's own setting", () => {
    expect(allowsCallWaiting({ ...directLine, userCallWaiting: true })).toBe(
      true,
    );
    expect(allowsCallWaiting({ ...directLine, userCallWaiting: false })).toBe(
      false,
    );
  });

  test('is off when the setting is absent', () => {
    expect(allowsCallWaiting(directLine)).toBe(false);
    expect(allowsCallWaiting(department)).toBe(false);
    expect(allowsCallWaiting({ ...department, settings: undefined })).toBe(
      false,
    );
  });

  test('a department that rings everyone at once follows its setting', () => {
    expect(
      allowsCallWaiting({
        ...department,
        settings: { ...settings, callWaiting: true },
      }),
    ).toBe(true);
    expect(
      allowsCallWaiting({
        ...department,
        settings: { ...settings, callWaiting: false },
      }),
    ).toBe(false);
  });

  test.each(['FIXED_ORDER', 'ROUND_ROBIN', 'LONGEST_IDLE'] as const)(
    'a department that rings by %s never rings a busy member',
    (openHoursRoutingType) => {
      expect(
        allowsCallWaiting({
          ...department,
          settings: { ...settings, openHoursRoutingType, callWaiting: true },
        }),
      ).toBe(false);
    },
  );

  test("a department's setting does not reach a user's own number", () => {
    expect(
      allowsCallWaiting({
        ...directLine,
        settings: { ...settings, callWaiting: true },
      }),
    ).toBe(false);
  });
});
