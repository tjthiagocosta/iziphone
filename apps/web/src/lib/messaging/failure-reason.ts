/** The kind of failure, as the thread names it before saying what to do. */
export type FailureType =
  | 'Invalid recipient'
  | 'Invalid number configuration'
  | 'Spam content'
  | 'Server failure'
  | 'Rejected';

/** Why a text failed: what kind of failure it was, and what the agent can do. */
export interface FailureReason {
  type: FailureType;
  sentence: string;
}

const OPTED_OUT: FailureReason = {
  type: 'Invalid recipient',
  sentence:
    'The contact opted out of texts from this line. They have to text START to it before they can receive texts again.',
};
const NOT_A_MOBILE: FailureReason = {
  type: 'Invalid recipient',
  sentence: 'This number cannot receive texts. Check it and try again.',
};
const LINE_CANNOT_TEXT_IT: FailureReason = {
  type: 'Invalid number configuration',
  sentence:
    'This line cannot text that number. Send from another line, or ask an administrator.',
};
const LINE_NOT_REGISTERED: FailureReason = {
  type: 'Invalid number configuration',
  sentence:
    'This line is not registered for business texting yet. An administrator has to finish its registration.',
};

/**
 * The failure codes that come up in practice, each with its type and a
 * sentence an agent can act on.
 *
 * The numbered codes are Twilio's. A failure reported after the send arrives
 * in a status callback that carries the code and no text, so without this the
 * thread could say only that the text failed. Three codes are the API's own:
 * a text refused because the contact opted out, one Twilio did not answer
 * for, and one Twilio answered it could not take for the moment.
 */
const KNOWN_FAILURES: ReadonlyMap<string, FailureReason> = new Map([
  [
    '30003',
    {
      type: 'Invalid recipient',
      sentence:
        'The phone it went to is switched off or out of reach. Try again later, or call the contact.',
    },
  ],
  [
    '30004',
    {
      type: 'Invalid recipient',
      sentence:
        'The number blocks this message. Reach the contact another way.',
    },
  ],
  [
    '30005',
    {
      type: 'Invalid recipient',
      sentence:
        'The number is unknown or no longer in service. Check it with the contact.',
    },
  ],
  [
    '30006',
    {
      type: 'Invalid recipient',
      sentence:
        'The number is a landline, or its carrier cannot take texts. Call the contact instead.',
    },
  ],
  ['21211', NOT_A_MOBILE],
  ['21614', NOT_A_MOBILE],
  ['21610', OPTED_OUT],
  ['recipient_suppressed', OPTED_OUT],
  [
    '21408',
    {
      type: 'Invalid number configuration',
      sentence:
        'Texting that region is not enabled on the Twilio account. Ask an administrator.',
    },
  ],
  ['21606', LINE_CANNOT_TEXT_IT],
  ['21612', LINE_CANNOT_TEXT_IT],
  ['30032', LINE_NOT_REGISTERED],
  ['30034', LINE_NOT_REGISTERED],
  [
    '30007',
    {
      type: 'Spam content',
      sentence:
        'The carrier filtered it as unwanted. Change the wording and try again.',
    },
  ],
  [
    '30001',
    {
      type: 'Server failure',
      sentence:
        'Twilio had too many texts queued for this line. Wait a moment and try again.',
    },
  ],
  [
    // Twilio answered the send with too many requests (429) or an error of
    // its own (5xx). After a 429 the text did not leave, but after a 5xx
    // Twilio may have created it before answering, so the sentence does not
    // promise that sending it again sends it only once.
    'provider_temporary_error',
    {
      type: 'Server failure',
      sentence:
        'Twilio was busy or had a problem of its own when the text was sent. Wait a moment and try again.',
    },
  ],
  [
    // Twilio did not answer, so whether it took the text is not known, and
    // sending it again could send it twice.
    'provider_transport_error',
    {
      type: 'Server failure',
      sentence:
        'Twilio did not answer, so the text may or may not have gone out. Check with the contact before sending it again.',
    },
  ],
  [
    '30008',
    {
      type: 'Rejected',
      sentence:
        'The carrier gave no reason. Try again later, or reach the contact another way.',
    },
  ],
]);

/**
 * Why a text failed, for the thread. A known code gets its type and
 * sentence. Any other code is a rejection with no reason this side knows: the
 * reason stored with the text is shown when there is one, and a sentence
 * naming the code when there is not. Null when the failure came with neither
 * a code nor a reason.
 */
export function failureReasonFor(failure: {
  failureCode: string | null;
  failureReason: string | null;
}): FailureReason | null {
  const { failureCode, failureReason } = failure;
  const known = failureCode ? KNOWN_FAILURES.get(failureCode) : undefined;

  if (known) {
    return known;
  }

  if (failureReason) {
    return { type: 'Rejected', sentence: failureReason };
  }

  return failureCode
    ? { type: 'Rejected', sentence: `Twilio reported error ${failureCode}.` }
    : null;
}
