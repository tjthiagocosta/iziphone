# 0028. The voice fallback is served by the API

Date: 2026-12-01 · Status: Accepted

## Context

Twilio asks a number's voice URL what to do with every call to it. That URL
is the call controller's. When the request fails, because the controller is
stopped, restarting, unreachable, answers with an error or takes too long,
Twilio asks the number's voice fallback URL instead, once, and ends the call
if that fails too.

Every number this deployment configured had its fallback on the call
controller as well, at a route that said a short apology and hung up. Twilio
asks for the fallback only when the controller has just failed, so the
fallback failed the same way, every time it was needed. The caller heard a
busy signal and nothing was logged here.

The readiness check also stood in the way of fixing that by hand: a number
whose fallback pointed anywhere but the controller's route was reported as
needing Reconnect, and Reconnect put the controller's route back.

## Decision

**The API serves the voice fallback**, at `POST /webhooks/twilio/fallback/voice`
(`apps/api/src/calls/voice-fallback.routes.ts`). The API is a different
process from the one that failed, and it is already public, for the messaging
webhooks and for media. The path is not under `/webhooks/twilio/voice/`, so a
proxy that sends that prefix to the call controller does not catch it.

It is the one voice webhook the API serves. The call controller still owns
every other: the voice URL, the status callback, the conference, recording
and voicemail callbacks, and the softphone's outgoing calls. Its own fallback
route is gone.

**It says one sentence and hangs up:** "We cannot take your call right now.
Please try again in a few minutes.", in the voice the controller's prompts
use. Nothing is recorded and nothing is written to call history. The route
needs nothing but the API process: no Postgres, no Redis, no bucket and no
call to the controller, so it answers while any of them is down. It checks
Twilio's signature like every Twilio webhook, and like them it is exempt
from the rate limiter. Each request is logged once, as a warning with the
call's sid and Twilio's `ErrorCode` and `ErrorUrl`, and never with a phone
number.

**`TWILIO_VOICE_FALLBACK_URL` is the one source of truth for what numbers
carry.** Unset, every number's fallback is the API's route. Set, to an
`https` URL, it is that address. Buy, Add and Reconnect write the configured
fallback, and the readiness check flags a number whose fallback is anything
else, a missing one included, as it flags any other webhook. There is no rule
that leaves a fallback set by hand alone: an operator who wants a different
one sets it here, and every number follows.

**Readiness does not judge hosts.** It compares the fallback with the
configured address and nothing more. It does not flag a fallback on the same
host as the voice URL: the API and the call controller may share a hostname
behind one proxy, and a hostname cannot say which process serves a path.

## Consequences

- With the call controller down, a caller hears that the line cannot take
  the call, instead of a busy signal, and the API's log has a line for each
  such call.
- What the API's route does not cover is a failure that takes the API down
  with the controller: the reverse proxy, the TLS certificate, DNS, or the
  machine both run on. `TWILIO_VOICE_FALLBACK_URL` is for that: an address
  hosted somewhere else, such as a TwiML Bin in the Twilio Console.
- A caller who reaches the fallback cannot leave a message, and the call is
  not in history. The warning in the API's log is the only trace here;
  Twilio's call log has the call.
- Changing `TWILIO_VOICE_FALLBACK_URL` makes every number fail the readiness
  check until it is reconnected, which is how the operator finds the numbers
  still carrying the old address.
- The API now answers one voice webhook, so the statement that the call
  controller owns Twilio's voice webhooks has this one exception.

## Alternatives considered

- **Voicemail on the fallback.** A `<Record>` on the API's route, with its
  recording callback on the API too, would let the caller leave a message
  that reaches history once the services are back. It would be a second call
  path in the API, which would have to resolve the number's owner, store a
  call and a recording and keep that in step with what the controller does
  for the same number. A spoken message covers the outage now; voicemail can
  be added on this route later.
- **Only an operator's own fallback**, such as a TwiML Bin, with no route
  here. It needs no code, but every deployment would have to set one up
  before any caller heard anything but a busy signal. It stays available as
  `TWILIO_VOICE_FALLBACK_URL`.
- **Leaving a fallback set by hand alone** on Buy, Add and Reconnect, and
  accepting any `https` fallback in readiness. Then nothing would say which
  fallback a number should have, a number added from another system would
  keep whatever it had, and readiness could not tell a deliberate fallback
  from a stale one. One setting that every number follows is simpler to
  check.
- **Flagging a fallback on the voice URL's host.** Rejected for the reason
  above: on a shared hostname it would flag the correct address, and on
  separate hostnames it adds nothing the comparison with the configured
  address does not already catch.
