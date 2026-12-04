# Decision records

For developers and for anyone wondering why something works the way it does.

A decision record is a short, numbered, immutable note about a decision that is
not obvious from the code: the context it was made in, the decision itself, and
the consequences that follow. It is written once and left alone. When a
decision changes, it gets a new record that supersedes the old one rather than
an edit, so the reasoning that was true at the time stays readable.

Not every choice needs one. A record earns its place when a reader of the code
would otherwise ask "why not the obvious way?".

| # | Decision | Date |
|---|---|---|
| [0001](0001-two-services-one-database.md) | Two services, one database | 2026-09-08 |
| [0002](0002-object-storage-behind-one-interface.md) | Object storage behind one interface | 2026-09-17 |
| [0003](0003-twilio-records-we-own-the-file.md) | Twilio records, we own the file | 2026-09-17 |
| [0004](0004-outbound-calls-carry-a-per-call-grant.md) | Outbound calls carry a per-call grant | 2026-09-17 |
| [0005](0005-voicemail-greeting-is-a-hosted-file-with-a-spoken-fallback.md) | The voicemail greeting is a hosted file with a spoken fallback | 2026-09-18 |
| [0006](0006-recordings-are-kept-until-deleted-by-default.md) | Recordings are kept until deleted by default | 2026-09-18 |
| [0007](0007-closed-system-with-invite-links.md) | A closed system with invite links | 2026-09-18 |
| [0008](0008-a-sender-is-not-always-a-phone-number.md) | A sender is not always a phone number | 2026-09-20 |
| [0009](0009-declining-a-call-stops-your-ring-only.md) | Declining a call stops your ring only | 2026-09-21 |
| [0010](0010-the-controller-relays-a-notification-it-does-not-understand.md) | The controller relays a notification it does not understand | 2026-09-22 |
| [0011](0011-a-lines-history-stays-with-the-owner-it-was-written-under.md) | A line's history stays with the owner it was written under | 2026-09-23 |
| [0012](0012-call-availability-belongs-to-the-controller.md) | Call availability belongs to the controller | 2026-09-23 |
| [0013](0013-a-call-nobody-answered-stays-missed.md) | A call nobody answered stays missed | 2026-10-02 |
| [0014](0014-a-calls-length-is-its-talk-time.md) | A call's length is its talk time | 2026-10-02 |
| [0015](0015-twilio-signatures-are-checked-unless-a-development-stack-says-otherwise.md) | Twilio signatures are checked unless a development stack says otherwise | 2026-10-02 |
| [0016](0016-a-number-is-released-only-from-the-reserve.md) | A number is released only from the reserve | 2026-09-23 |
| [0017](0017-adding-a-number-the-account-holds-takes-it-over.md) | Adding a number the account holds takes it over | 2026-10-02 |
| [0018](0018-an-admin-chooses-the-campaign-a-number-texts-through.md) | An admin chooses the campaign a number texts through | 2026-11-17 |
| [0019](0019-missed-incoming-texts-are-read-back-from-twilio.md) | Missed incoming texts are read back from Twilio | 2026-11-19 |
| [0020](0020-an-incoming-call-closes-the-dialer.md) | An incoming call closes the dialer | 2026-12-01 |
| [0021](0021-a-failed-softphone-device-is-replaced-between-calls.md) | A failed softphone device is replaced between calls | 2026-12-01 |
| [0022](0022-browser-tests-run-the-real-app-against-fakes.md) | Browser tests run the real app against fakes | 2026-12-01 |
| [0023](0023-a-text-that-did-not-arrive-says-so.md) | A text that did not arrive says so | 2026-12-01 |
| [0024](0024-received-media-is-served-inert-and-shown-by-its-type.md) | Received media is served inert and shown by its type | 2026-12-01 |
| [0025](0025-call-events-are-a-stream-the-api-reads-from-where-it-left-off.md) | Call events are a stream the API reads from where it left off | 2026-12-01 |
| [0026](0026-a-call-names-every-agent-who-handled-it.md) | A call names every agent who handled it | 2026-12-01 |
| [0027](0027-a-hangup-ends-the-call-only-for-the-agent-talking-on-it.md) | A hangup ends the call only for the agent talking on it | 2026-12-01 |
| [0028](0028-the-voice-fallback-is-served-by-the-api.md) | The voice fallback is served by the API | 2026-12-01 |
| [0029](0029-a-calls-state-and-the-events-that-report-it-are-one-write.md) | A call's state and the events that report it are one write | 2026-12-01 |
| [0030](0030-the-softphones-status-follows-its-registration.md) | The softphone's status follows its registration, not its last error | 2026-12-01 |
| [0031](0031-the-agent-on-a-call-can-add-one-more-person.md) | The agent on a call can add one more person | 2026-12-02 |
| [0032](0032-the-screen-shows-who-is-on-a-call-from-what-the-controller-says.md) | The screen shows who is on a call from what the controller says | 2026-12-02 |
| [0033](0033-a-transfer-can-ask-the-teammate-first.md) | A transfer can ask the teammate first | 2026-12-02 |
| [0034](0034-the-softphone-shows-an-ask-and-reads-a-missed-roster-back.md) | The softphone shows an ask, and reads a missed roster back | 2026-12-02 |
| [0035](0035-an-inbound-call-rings-by-its-offer.md) | An inbound call rings by its offer | 2026-12-03 |
| [0036](0036-a-send-twilio-turned-away-for-the-moment-reads-message-failed.md) | A send Twilio turned away for the moment reads "Message failed" | 2026-12-03 |
| [0037](0037-a-number-can-leave-iziphone-and-stay-on-the-account.md) | A number can leave iziphone and stay on the Twilio account | 2026-12-03 |
| [0038](0038-a-call-names-an-outside-number-that-was-added-to-it.md) | A call names an outside number that was added to it | 2026-12-03 |
| [0039](0039-a-teammate-is-rung-by-the-offer-too.md) | A teammate is rung by the offer too | 2026-12-03 |
| [0040](0040-a-second-call-waits-behind-the-first.md) | A second call waits behind the first | 2026-12-03 |
| [0041](0041-ring-orders-and-ringing-before-the-hold-music.md) | Ring orders, and ringing before the hold music | 2026-12-03 |
| [0042](0042-do-not-disturb-for-a-while.md) | Do not disturb for a while | 2026-12-03 |
| [0043](0043-a-member-can-be-left-out-of-a-departments-ring.md) | A member can be left out of a department's ring | 2026-12-03 |
| [0044](0044-a-call-can-be-sent-to-a-teammates-voicemail.md) | A call can be sent to a teammate's voicemail | 2026-12-03 |
| [0045](0045-an-added-teammate-sees-the-hold.md) | An added teammate sees the hold | 2026-12-03 |
| [0046](0046-one-session-in-a-cookie-or-a-header.md) | One session, in a cookie or in a header | 2026-12-03 |
| [0047](0047-the-realtime-token-is-short-and-its-expiry-is-enforced.md) | The realtime token is short and its expiry is enforced | 2026-12-03 |
| [0048](0048-a-stack-describes-itself.md) | A stack describes itself | 2026-12-03 |
| [0049](0049-a-device-belongs-to-the-session-that-registered-it.md) | A device belongs to the session that registered it | 2026-12-03 |
| [0050](0050-a-session-lasts-six-months-from-its-last-use.md) | A session lasts six months from its last use | 2026-12-03 |
| [0051](0051-a-stack-rings-its-own-phones-with-its-companys-push-key.md) | A stack rings its own phones with its company's push key | 2026-12-03 |
| [0052](0052-a-signed-in-phone-makes-its-user-reachable.md) | A signed-in phone makes its user reachable | 2026-12-03 |

## Writing one

Copy the shape of an existing record: `# NNNN. Title`, a date line, then
Status, Context, Decision, Consequences and Alternatives considered. Number it
one above the highest, name the file `NNNN-kebab-case-title.md`, and add a row
here.
