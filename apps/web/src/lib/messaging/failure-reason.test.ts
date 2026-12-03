import { describe, expect, test } from 'vitest';
import { failureReasonFor } from './failure-reason';

describe('failureReasonFor', () => {
  test.each([
    [
      '30003',
      'Invalid recipient',
      'The phone it went to is switched off or out of reach. Try again later, or call the contact.',
    ],
    [
      '30004',
      'Invalid recipient',
      'The number blocks this message. Reach the contact another way.',
    ],
    [
      '30005',
      'Invalid recipient',
      'The number is unknown or no longer in service. Check it with the contact.',
    ],
    [
      '30006',
      'Invalid recipient',
      'The number is a landline, or its carrier cannot take texts. Call the contact instead.',
    ],
    [
      '21211',
      'Invalid recipient',
      'This number cannot receive texts. Check it and try again.',
    ],
    [
      '21614',
      'Invalid recipient',
      'This number cannot receive texts. Check it and try again.',
    ],
    [
      '21610',
      'Invalid recipient',
      'The contact opted out of texts from this line. They have to text START to it before they can receive texts again.',
    ],
    [
      'recipient_suppressed',
      'Invalid recipient',
      'The contact opted out of texts from this line. They have to text START to it before they can receive texts again.',
    ],
    [
      '21408',
      'Invalid number configuration',
      'Texting that region is not enabled on the Twilio account. Ask an administrator.',
    ],
    [
      '21606',
      'Invalid number configuration',
      'This line cannot text that number. Send from another line, or ask an administrator.',
    ],
    [
      '21612',
      'Invalid number configuration',
      'This line cannot text that number. Send from another line, or ask an administrator.',
    ],
    [
      '30032',
      'Invalid number configuration',
      'This line is not registered for business texting yet. An administrator has to finish its registration.',
    ],
    [
      '30034',
      'Invalid number configuration',
      'This line is not registered for business texting yet. An administrator has to finish its registration.',
    ],
    [
      '30007',
      'Spam content',
      'The carrier filtered it as unwanted. Change the wording and try again.',
    ],
    [
      '30001',
      'Server failure',
      'Twilio had too many texts queued for this line. Wait a moment and try again.',
    ],
    [
      'provider_temporary_error',
      'Server failure',
      'Twilio was busy or had a problem of its own when the text was sent. Wait a moment and try again.',
    ],
    [
      'provider_transport_error',
      'Server failure',
      'Twilio did not answer, so the text may or may not have gone out. Check with the contact before sending it again.',
    ],
    [
      '30008',
      'Rejected',
      'The carrier gave no reason. Try again later, or reach the contact another way.',
    ],
  ])(
    'names the type of code %s and says what to do',
    (failureCode, type, sentence) => {
      expect(failureReasonFor({ failureCode, failureReason: null })).toEqual({
        type,
        sentence,
      });
    },
  );

  test('prefers the sentence for a known code to the text stored with it', () => {
    expect(
      failureReasonFor({
        failureCode: 'recipient_suppressed',
        failureReason: 'Inbound STOP keyword',
      })?.type,
    ).toBe('Invalid recipient');
  });

  test('prefers its own sentence to what Twilio said when it could not take a text for the moment', () => {
    expect(
      failureReasonFor({
        failureCode: 'provider_temporary_error',
        failureReason: 'Too Many Requests',
      }),
    ).toEqual({
      type: 'Server failure',
      sentence:
        'Twilio was busy or had a problem of its own when the text was sent. Wait a moment and try again.',
    });
  });

  test('reads a code it does not know as rejected, with the stored reason', () => {
    expect(
      failureReasonFor({
        failureCode: '21617',
        failureReason: 'The concatenated message body exceeds the limit.',
      }),
    ).toEqual({
      type: 'Rejected',
      sentence: 'The concatenated message body exceeds the limit.',
    });
  });

  test('names a code it does not know when nothing else was stored', () => {
    expect(
      failureReasonFor({ failureCode: '30010', failureReason: null }),
    ).toEqual({ type: 'Rejected', sentence: 'Twilio reported error 30010.' });
  });

  test('does not take a code that happens to name an object property as known', () => {
    expect(
      failureReasonFor({ failureCode: 'constructor', failureReason: null }),
    ).toEqual({
      type: 'Rejected',
      sentence: 'Twilio reported error constructor.',
    });
  });

  test('has nothing to say for a failure with neither a code nor a reason', () => {
    expect(failureReasonFor({ failureCode: null, failureReason: null })).toBe(
      null,
    );
  });
});
