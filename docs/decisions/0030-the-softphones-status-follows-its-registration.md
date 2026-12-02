# 0030. The softphone's status follows its registration, not its last error

Date: 2026-12-01 · Status: Accepted. Supersedes the "Any other device error
is shown and left to the SDK" point of
[0021](0021-a-failed-softphone-device-is-replaced-between-calls.md).

## Context

The dot in the navbar says whether the softphone can take and place calls.
It read "Offline" whenever Twilio's device reported an error, and went back
to "Online" only on the device's next `registered` event.

Twilio's device reports more than its own failures through its `error`
event. The errors of a call on it and of its signalling are raised there
too, and none of them changes the device's registration: the SDK moves a
device between unregistered, registering and registered only through its own
state events. A device that was registered when a call's media failed is
still registered afterwards and still rings, but no `registered` event
follows, because nothing was lost. The dot stayed grey on a working phone
until the page was reloaded.

The softphone also kept one message for two things: why the phone is not
ready, and what went wrong with a call. A call's error could be shown as the
phone's, the phone's above the bar of a call it had nothing to do with, and
a call that could not be placed said nothing, because nothing on screen read
that message once the attempt was over.

## Decision

- **The status follows the registration events.** `registering`,
  `registered` and `unregistered` are the only reports that move it. An error
  on the device does not.
- **A refused access token is the one error that counts** (Twilio's 20101 to
  20199): the device will not register again with that token, so it reads as
  in error and is replaced between calls, as
  [0021](0021-a-failed-softphone-device-is-replaced-between-calls.md)
  decided. The 45 s bound of that record still catches every other way a
  device can stop being registered.
- **A token renewal that fails changes nothing on screen.** The device is
  still registered on the token it has. If that token runs out before a
  renewal gets through, Twilio refuses it and the device is replaced.
- **Two messages, two places.** What is wrong with the phone is said by the
  dot. What went wrong with a call is said on that call's bar and goes with
  it. An attempt to place a call that never became one is said where the bar
  would be, with the number and the reason, until the agent dismisses it or
  the next call starts or rings.
- **An error from a call that has left the screen is dropped.** There is no
  bar to say it on, and it is not about the next call.

## Consequences

- The dot no longer turns grey on a phone that still rings.
- A device error that is not a refused token is not shown anywhere. One that
  costs the device its registration is seen as the phone going back to
  "Connecting...", and, if it does not come back within the bound, as "The
  phone took too long to connect" rather than Twilio's own words for it.
- A failed token renewal is not visible to the agent until the old token
  runs out, at which point the phone recovers by itself or says why not.
- An agent whose call was refused, by the line they chose or by the phone
  not being ready, is told so and for which number.

## Alternatives considered

- **Ask the device for its state after each error.** It would also tell the
  truth, but the registration events already do, and it widens what the
  softphone needs from the SDK for no new information.
- **Keep showing every device error next to the dot.** The errors of a call
  are already said on its bar, and the rest are not something an agent can
  act on while the phone is registered.
- **Show a failed token renewal as an error at once.** The phone would read
  as offline while it still rings, which is the defect this record removes.
