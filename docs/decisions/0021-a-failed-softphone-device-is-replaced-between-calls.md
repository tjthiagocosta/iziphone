# 0021. A failed softphone device is replaced between calls

Date: 2026-12-01 · Status: Accepted

## Context

The softphone is a Twilio Voice device that the browser registers when the
agent signs in. A device that could not start is already tried again on a new
one, waiting from 1 s doubling to 30 s
(`apps/web/src/lib/api/retry.ts`). A device that started and then failed was
not: it stayed broken until the page was reloaded.

The common case is a laptop that sleeps longer than the voice token's
lifetime of one hour. On waking, the device's signalling connection is gone,
Twilio refuses the old token (error 20104), and the device goes back to
registering and never gets there. Renewing the token on that device does not
help. The agent looks online everywhere except on the phone, and calls to
them do not ring their browser.

## Decision

A device that fails in a way it cannot recover from by itself is destroyed
and replaced by a new one with a new token, exactly as a failed start is
tried again. The decision lives in `TelephonySession`, which is tested with a
fake device and a fake token source.

- **What counts as failed.** Twilio refusing the device's access token (its
  20101 to 20199 errors), or the device going 45 s without being registered.
  Twilio's SDK reconnects a lost signalling connection itself, waiting up to
  20 s between tries, so 45 s leaves it one full try first. Any other device
  error is shown and left to the SDK. A device that registers again inside
  the bound is kept.
- **Never during a call.** A device with a call on it, a call ringing it, or
  a call being dialed through it is not replaced: destroying it would end
  that call. It is replaced as soon as that call ends, and a dial that is
  refused counts as ended.
- **Backoff.** The wait before each new device follows the shared retry rule:
  1 s, doubling, never more than 30 s. A device that stayed registered for a
  minute ends the run of failures, so the next failure waits 1 s again; one
  that fails sooner counts on. Without that, a token the API mints but
  Twilio refuses would replace the device about once a second, and ten
  agents behind one office address would share one API rate limit of 100
  requests a minute.
- **Only the current device is listened to.** A destroyed device still
  reports as it is torn down, and its reports are ignored.

## Consequences

- An agent whose computer slept past the token's lifetime is reachable again
  within seconds of waking when Twilio reports the expired token, and within
  about a minute when it only stops registering, without a reload.
- A misconfigured voice token (a key Twilio does not accept) keeps being
  retried every 30 s per open tab, as a failed start already is, instead of
  being reported once.
- During a call on a device that has failed, the phone reads as being in
  error until the call ends.
- Nothing is checked when the page becomes visible again; recovery waits for
  the device to report the error, or for the bound to run out.

## Alternatives considered

- **Renew the token on the same device.** That is what already happened,
  and it does not bring back a device whose signalling connection has gone.
- **Check the device and the token's age whenever the page becomes
  visible.** Possibly quicker after a sleep, but the device reports the
  expired token or stops registering on its own, and a check on every tab
  switch is one more path that could replace a working device. Left for
  later.
- **Replace the device during a call and let the call drop.** Rejected: the
  agent is on the phone, which is the thing the replacement is for.
