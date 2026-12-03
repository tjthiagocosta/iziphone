# 0036. A send Twilio turned away for the moment reads "Message failed"

Date: 2026-12-03 · Status: Accepted. Changes the point of
[0023](0023-a-text-that-did-not-arrive-says-so.md) that the web reads only
the API's two codes as "Message failed", and its consequence that a send
Twilio answered with a temporary error is stored under Twilio's own code and
reads "Undelivered". The rest of 0023 stands: its six readings and their
labels, the storage split between `FAILED` and `REJECTED`, and the failure
types.

## Context

When the API sends a text, Twilio can answer the send request itself with a
temporary error: HTTP 429 when the account is sending too fast, or a 5xx when
Twilio has trouble of its own. The API stored such a send `FAILED` under
Twilio's own error code. A `FAILED` text with any code but the API's own two
reads "Undelivered", which says the text was sent and the carrier did not
deliver it. Nothing reached a carrier here, so the reading was wrong: the
code a send like this carries could not be told apart from a carrier's.

## Decision

- A send Twilio itself turned away for the moment (HTTP 429 or a 5xx) is
  stored `FAILED` under the API's own code `provider_temporary_error`, in the
  family of `recipient_suppressed` and `provider_transport_error`.
- Nothing Twilio answered is lost: its HTTP status, its own error code and
  its answer are kept in the message's provider payload, and its message
  stays the stored reason.
- The web reads `provider_temporary_error` as "Message failed", with the
  "Server failure" type and a sentence that tells the agent to wait a moment
  and try again.
- A send Twilio refused for good is stored `REJECTED` under Twilio's code, as
  before, and a text the carrier reports undelivered still reads
  "Undelivered".

## Consequences

- A thread and an inbox row show "Message failed" for a send Twilio turned
  away, as they already did for a text the API refused before Twilio had it.
- The stored failure code of such a send is no longer Twilio's; a reader who
  needs Twilio's code finds it in the provider payload.
- After a 429 the text did not leave. After a 5xx Twilio may have created the
  message before it answered with the error, so the sentence asks the agent
  to wait and try again without promising that a second send cannot arrive
  twice.
- Sending the same draft again behaves as it did, because the status is
  still `FAILED`.

## Alternatives considered

- **Storing it `REJECTED`.** It would read "Message failed" with no new
  code, but it would change what a resend of the same draft does, which
  tells `FAILED` from `REJECTED`.
- **A new status for it.** A schema change, and a new case in every rule
  that reads a status, for one kind of failure that a code already
  distinguishes.
- **Keeping Twilio's code and teaching the web its temporary codes.** The
  web would have to know which of Twilio's codes come from the send request
  and which from a carrier, and a code Twilio adds later would read
  "Undelivered" again.
