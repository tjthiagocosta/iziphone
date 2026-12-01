# 0020. An incoming call closes the dialer

Date: 2026-12-01 · Status: Accepted

## Context

An incoming call is offered on a full-screen card with the only Answer and
Decline buttons. The dialer is a modal dialog. A modal dialog makes the rest
of the page unreachable while it is open: the pointer cannot click outside
it, the keyboard focus cannot leave it, and assistive technology is told the
rest of the page is hidden. A call that rang while the dialer was open could
therefore not be answered until the agent noticed and closed the dialer, and
an agent busy typing a number often did not notice before the ring ran out.

Two ways out were open: put the incoming call in a layer above every dialog,
or close the open dialog when a call starts ringing.

## Decision

An incoming call on screen closes the dialer, in the same render in which the
call first shows, and the dialer cannot be opened while it rings. The dialer
keeps the number that was typed in it, so opening it again after the call
carries on where the agent left off. It does not reopen by itself: an
answered call would put it back over the call bar, and a declined one would
pop it up when the agent may have moved on.

The incoming call is announced as an alert dialog, and the card itself takes
the keyboard focus when it appears; Tab reaches Decline, then Answer. Answer
does not take the focus: an agent typing a reply when the call arrives would
answer it with their next space or Enter, before seeing the card, and in a
department that rings everybody at once that also stops their teammates'
ring. A key that lands on the card does nothing.

The rule is one pure function (`dialerStaysOpen` in
`apps/web/src/lib/telephony/incoming-offer.ts`); the layout applies it.

## Consequences

- An agent with the dialer open can answer with one click a moment after the
  ring starts: the dialer's closing animation, about a fifth of a second,
  still holds the pointer. From the keyboard it takes Tab twice and Enter,
  which is the price of never answering by accident.
- The dialer is the only dialog in the part of the app where calls ring. The
  in-call keypad exists only during a call, when no other call is offered
  (decision 0012), and the admin console has no softphone. A new dialog in
  the calling part of the app has to give way to an incoming call the same
  way.
- An open menu or list (the status menu, a line picker) is not a dialog and
  is left alone: the first click outside it closes it, the second answers.

## Alternatives considered

- **A layer above every dialog.** Rejected: a modal dialog does more than
  sit on top. It turns off pointer events on the page, holds the keyboard
  focus inside itself and hides the rest of the page from assistive
  technology, so the incoming call would have to undo each of those against
  the dialog library, and a click on it would still count as a click outside
  the dialog and close it.
- **Reopen the dialer when the call is over.** Rejected for the reasons
  above; the typed number is kept instead.
- **Focus the Answer button, so one key answers.** Rejected: a button is
  pressed by Enter as the key goes down and by Space as it comes up, so a
  keystroke meant for the message being written would answer the call.
