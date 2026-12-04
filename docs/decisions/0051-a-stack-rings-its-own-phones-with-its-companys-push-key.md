# 0051. A stack rings its own phones with its company's push key

Date: 2026-12-03 · Status: Accepted

## Context

A phone app is coming, and a phone signed in to a stack has to ring when its
user is offered a call, even when the app is closed. The only way to wake a
closed app on the phone is a push sent through Apple's push service, which
takes a push only from a holder of a key from the developer account the app
is published under.

There is no single app. Each company that runs a stack publishes its own copy,
under its own name and its own developer account, so each copy can be woken
only with that company's key. A stack serves one company.

A softphone in a browser is rung by the offer the call controller sends on
its socket ([0035](0035-an-inbound-call-rings-by-its-offer.md),
[0039](0039-a-teammate-is-rung-by-the-offer-too.md)): no call is placed to ring
it, and answering is a request against the offer. A phone should ring the
same way, by the offer, so there is one kind of ring and one way to answer.

The call controller decides who is offered a call, but holds no database and
must not hold anything that would let it act on a user's phone outside a
call: the API keeps the devices and their push tokens
([0049](0049-a-device-belongs-to-the-session-that-registered-it.md)).

## Decision

1. **Each stack holds its own company's push key** (`APNS_KEY`,
   `APNS_KEY_ID`, `APNS_TEAM_ID`), set by whoever runs it, all three or none.
   Without them the stack rings no phone and still runs.
2. **A phone is rung by a push carrying the offer.** When the controller
   offers a call to users, it asks the API (`POST /internal/phones/ring`),
   and the API sends every device of theirs whose session has not expired a
   VoIP push whose payload is the offer, the same one a softphone receives.
   The push may wait at most ten seconds; nothing is retried; no push cancels
   a ring, because every such push must show a call. The app answers or
   declines through the controller like a softphone.
3. **Only the API sends pushes and holds the key and the tokens.** It talks
   to the push service itself, over one long-lived HTTP/2 connection per
   environment, kept alive by TCP keepalive, checked with a PING before a
   push after a quiet spell, and replaced when it does not answer.
4. **The controller learns who has a phone from a set the API writes**: the
   users with a device whose session is alive, rewritten whole every 15
   seconds and on every registration and removal through the API, and left
   to run out after a minute.
5. **A device the push service says can never ring is removed**: one whose
   token is gone (unless the app registered again since), and one whose token
   is wrong for the app or its environment.
6. **A stack says whether it can ring phones**: `call-push` in the server
   info's `features`, only when it holds a key
   ([0048](0048-a-stack-describes-itself.md)).

## Consequences

- A company's stack depends on nothing shared to ring its phones: no relay,
  no other company's key, no service run by anybody else.
- Whoever runs a stack has one more secret to keep, from the company's
  developer account. A wrong one is refused at start when it is not a key at
  all, and logged at error at the first call when the push service refuses
  it.
- One kind of ring for every client: the offer, on a socket or in a push.
  The rules of who is offered a call stay in one place, the controller.
- A user leaves the ringable set up to 15 seconds after their last session
  ends by a road other than the device routes. In that window the API is
  asked to ring them and finds no live device. Nothing else is touched to
  make it faster.
- The push carries the caller's number and the names in the offer through
  the push service to the phone. It does not carry the offer's `metadata`,
  and a payload too large even without the names is not sent.
- The admin console has no place for a push failure yet; a set-up failure is
  in the API's log only.

## Alternatives considered

- **A call dialled to the phone by the telephony provider.** It would wake
  the app through the provider's own push, but it brings back a second kind
  of ring beside the offer, with its own way to answer, and the provider's
  limit on how many such calls may be placed at once.
- **One shared app with a relay holding one key.** Every company would ship
  under one name, and a service run for all of them would hold the key and
  see every ring. Each company publishes its own app, and a stack should not
  depend on anything outside it.
- **The controller sending the push itself.** It already knows the offer. It
  would then hold the device tokens and the key, which together can put a
  call on any of the company's phones, in the service that is meant to hold
  no user data and no database.
- **A mirror of the devices in Redis, kept by hooks on every way a session
  ends.** The controller could read the tokens or the ringable users with no
  delay. Every road that ends a session (sign-out, revocation, an access
  link, a deleted user, expiry, and any added later) would have to remember
  it, which is what 0049 set out to avoid; a set rewritten from the database
  is never further from the truth than one refresh.
