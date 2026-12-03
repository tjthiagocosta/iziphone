# 0045. An added teammate sees the hold

Date: 2026-12-03 · Status: Accepted

Amends one point of
[0034](0034-the-softphone-shows-an-ask-and-reads-a-missed-roster-back.md):
"`held` on a roster is believed in exactly two cases". It is now believed in
three. The rest of 0034 stands.

## Context

When the host of a call puts it on hold, everyone else on it hears hold
music, the teammate they added included
([0031](0031-the-agent-on-a-call-can-add-one-more-person.md)). The host's bar
says so ("On hold · 0:33"); the added teammate's said nothing, and read as
an ordinary call while they listened to music. The roster the controller
sends them already carried `held: true`, but their softphone did not believe
it.

0034 believes a roster's `held` only when the roster makes the user host or
settles an ask. Everywhere else the softphone's own hold stands, because a
roster built just before the user's own Hold or Resume can arrive after it
and would undo it on screen. That reason is about a user who has a Hold to
press. An added teammate has Mute, Keypad and End, and no Hold: there is no
hold of their own for a roster to cross.

## Decision

- **For an added teammate, the roster's `held` is the truth.** While the
  latest roster says the call is held, their bar reads "On hold" with the
  call's length, in the place and the form the host's bar uses for its own
  hold. When a roster says it is no longer held, the bar goes back to what it
  showed before.
- **The revision rule still applies.** A roster older than the one shown is
  dropped, so a late roster never puts the hold back on or takes it off.
- **`held` on a roster is believed in three cases**: the roster makes the
  user the host, it settles an ask whose outcome was missed, or the user is
  the teammate the host added. Otherwise the softphone's own hold stands.
- **Nothing changes for the host or for an ask.** Neither the host's bar nor
  either bar of an ask reads `held` any differently from 0034.
- **The added teammate still has no Hold.** Seeing the hold gives them no
  control over it.

## Consequences

- An added teammate knows why they hear music, and for how long the call has
  run, without asking the host.
- Their bar follows the roster only. A roster that is lost leaves the bar as
  it was until the next roster or the next reconnect reads it back, as 0034
  already accepts for the rest of a roster.
- Whether the user is the added teammate is read from the roster and the
  offer together, so a teammate the roster later names host is handled by
  0034's first case, not this one.

## Alternatives considered

- **Believe every roster's `held`.** Rejected for 0034's reason: the host's
  own Hold and Resume would be undone on screen by a roster that crossed
  them.
- **Tell the added teammate with a notice instead of the status line.**
  Rejected: a notice comes once and goes, while a hold can last; the line is
  where the host already reads it.
- **Give the added teammate a Hold.** Rejected: 0031 holds everyone else
  only from the host's side, and a second Hold on the same call would need
  rules for who resumes it.
