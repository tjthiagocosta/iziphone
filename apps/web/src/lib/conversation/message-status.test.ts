import type { Message, MessageStatus } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  messageFailure,
  messageStatusReading,
  nextStatusChangeAt,
  STATUS_UNKNOWN_AFTER_MS,
} from './message-status';

const CREATED = '2026-04-06T12:00:00.000Z';
const createdAt = Date.parse(CREATED);
const MINUTE_MS = 60 * 1000;
const CARRIER_TOOK_IT = '2026-04-06T12:00:03.000Z';

function outbound(
  status: MessageStatus,
  overrides: Partial<Message> = {},
): Pick<
  Message,
  | 'direction'
  | 'status'
  | 'failureCode'
  | 'failureReason'
  | 'sentAt'
  | 'createdAt'
> {
  return {
    direction: 'OUTBOUND',
    status,
    failureCode: null,
    failureReason: null,
    sentAt: null,
    createdAt: CREATED,
    ...overrides,
  };
}

describe('messageFailure', () => {
  test('reads a text Twilio refused, or took and could not send, as failed', () => {
    expect(messageFailure(outbound('REJECTED'))).toBe('failed');
  });

  test.each(['recipient_suppressed', 'provider_transport_error'])(
    'reads a text refused here with %s as failed: it never reached Twilio',
    (failureCode) => {
      expect(messageFailure(outbound('FAILED', { failureCode }))).toBe(
        'failed',
      );
    },
  );

  test('reads a text Twilio could not take for the moment as failed', () => {
    expect(
      messageFailure(
        outbound('FAILED', { failureCode: 'provider_temporary_error' }),
      ),
    ).toBe('failed');
  });

  test.each([
    ['FAILED', '30003'],
    ['FAILED', null],
    ['EXPIRED', null],
  ] as const)(
    'reads a %s text with code %s as undelivered',
    (status, failureCode) => {
      expect(messageFailure(outbound(status, { failureCode }))).toBe(
        'undelivered',
      );
    },
  );

  test.each([
    'PENDING',
    'ACCEPTED',
    'DELIVERED',
    'BUFFERED',
    'UNKNOWN',
  ] as const)('reads a %s text as no failure', (status) => {
    expect(messageFailure(outbound(status))).toBeNull();
  });

  test('never reads an incoming text as failed', () => {
    expect(
      messageFailure({
        direction: 'INBOUND',
        status: 'FAILED',
        failureCode: null,
      }),
    ).toBeNull();
  });
});

describe('messageStatusReading', () => {
  const soon = createdAt + MINUTE_MS;
  const late = createdAt + STATUS_UNKNOWN_AFTER_MS;

  test('shows a text Twilio has not handed to the carrier as sending', () => {
    for (const status of ['PENDING', 'ACCEPTED'] as const) {
      expect(messageStatusReading(outbound(status), soon)).toEqual({
        kind: 'sending',
        label: 'Sending…',
        hint: null,
      });
    }
  });

  test('shows a text the carrier took as sent', () => {
    expect(
      messageStatusReading(
        outbound('ACCEPTED', { sentAt: CARRIER_TOOK_IT }),
        soon,
      ),
    ).toEqual({ kind: 'sent', label: 'Sent', hint: null });
  });

  test('keeps a sent text sent however old, and says on hover that delivery is not confirmed', () => {
    expect(
      messageStatusReading(
        outbound('ACCEPTED', { sentAt: CARRIER_TOOK_IT }),
        late + 60 * MINUTE_MS,
      ),
    ).toEqual({
      kind: 'sent',
      label: 'Sent',
      hint: 'The carrier has not confirmed delivery. Some carriers never do.',
    });
  });

  test('shows a delivered text as delivered, however old', () => {
    expect(
      messageStatusReading(
        outbound('DELIVERED', { sentAt: CARRIER_TOOK_IT }),
        late + 60 * MINUTE_MS,
      ),
    ).toEqual({ kind: 'delivered', label: 'Delivered', hint: null });
  });

  test.each(['PENDING', 'ACCEPTED'] as const)(
    'shows a %s text still sending as status unknown from ten minutes on',
    (status) => {
      expect(messageStatusReading(outbound(status), late - 1)?.kind).toBe(
        'sending',
      );
      expect(messageStatusReading(outbound(status), late)).toEqual({
        kind: 'unknown',
        label: 'Status unknown',
        hint: 'Nothing has confirmed this text was sent.',
      });
    },
  );

  test('shows a text the API does not know the status of as unknown', () => {
    expect(messageStatusReading(outbound('UNKNOWN'), soon)?.kind).toBe(
      'unknown',
    );
  });

  test('shows a refused text as failed, with its type and what to do', () => {
    expect(
      messageStatusReading(
        outbound('REJECTED', {
          failureCode: '21610',
          failureReason: 'Attempt to send to unsubscribed recipient',
        }),
        soon,
      ),
    ).toEqual({
      kind: 'failed',
      label: 'Message failed',
      reason: {
        type: 'Invalid recipient',
        sentence:
          'The contact opted out of texts from this line. They have to text START to it before they can receive texts again.',
      },
    });
  });

  test('shows a text Twilio could not take for the moment as failed, with a server failure and what to do', () => {
    expect(
      messageStatusReading(
        outbound('FAILED', {
          failureCode: 'provider_temporary_error',
          failureReason: 'Too Many Requests',
        }),
        soon,
      ),
    ).toEqual({
      kind: 'failed',
      label: 'Message failed',
      reason: {
        type: 'Server failure',
        sentence:
          'Twilio was busy or had a problem of its own when the text was sent. Wait a moment and try again.',
      },
    });
  });

  test('shows a text the carrier did not deliver as undelivered, with its type and what to do', () => {
    expect(
      messageStatusReading(outbound('FAILED', { failureCode: '30006' }), soon),
    ).toEqual({
      kind: 'undelivered',
      label: 'Undelivered',
      reason: {
        type: 'Invalid recipient',
        sentence:
          'The number is a landline, or its carrier cannot take texts. Call the contact instead.',
      },
    });
  });

  test('shows an expired text as undelivered', () => {
    expect(messageStatusReading(outbound('EXPIRED'), soon)).toEqual({
      kind: 'undelivered',
      label: 'Undelivered',
      reason: null,
    });
  });

  test('shows nothing for an incoming text', () => {
    expect(
      messageStatusReading(
        { ...outbound('RECEIVED'), direction: 'INBOUND' },
        late,
      ),
    ).toBeNull();
  });
});

describe('nextStatusChangeAt', () => {
  test('is when the oldest text on its way turns ten minutes old', () => {
    const later = new Date(createdAt + 2 * MINUTE_MS).toISOString();

    expect(
      nextStatusChangeAt(
        [outbound('ACCEPTED', { createdAt: later }), outbound('PENDING')],
        createdAt + MINUTE_MS,
      ),
    ).toBe(createdAt + STATUS_UNKNOWN_AFTER_MS);
  });

  test('counts a sent text, whose hover text changes at ten minutes', () => {
    expect(
      nextStatusChangeAt(
        [outbound('ACCEPTED', { sentAt: CARRIER_TOOK_IT })],
        createdAt + MINUTE_MS,
      ),
    ).toBe(createdAt + STATUS_UNKNOWN_AFTER_MS);
  });

  test('is null when nothing on the page will change by itself', () => {
    expect(
      nextStatusChangeAt(
        [
          outbound('DELIVERED'),
          outbound('FAILED'),
          outbound('ACCEPTED'),
          { ...outbound('RECEIVED'), direction: 'INBOUND' },
        ],
        createdAt + STATUS_UNKNOWN_AFTER_MS,
      ),
    ).toBeNull();
  });
});
