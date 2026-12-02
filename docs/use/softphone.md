# The softphone

For agents. Covers placing a call, taking one, and the controls on a call in
progress.

## Before you can call

The phone registers itself when you sign in, and the browser asks for the
microphone before it does. A coloured dot in the navbar says where it stands:
green "Online - Ready to receive calls", yellow "Connecting...", grey "Offline -
Cannot receive calls". Green needs both the phone and the realtime connection,
so a grey or yellow dot means no call can be placed or received yet.

If the phone cannot register because a server is busy or out of reach for a
moment, it keeps trying on its own until it gets through. It gives up only when
waiting would not help, and the grey dot then says why: the microphone was
blocked or could not be used (allow it in the browser, or plug one in, and
reload), the server refused the phone, or the browser cannot run it.

The same goes for a phone that was online and lost its connection, for
example after the computer slept for more than an hour: the dot turns yellow
and the phone reconnects by itself within about a minute of the computer
waking, without a reload. A call you are on is never cut for this; if the
phone loses its connection during a call, it reconnects once the call is
over.

## Do not disturb

Click the dot to switch **Do not disturb** on or off. While it is on, the dot is
red and no call is offered to you: a call to your own number goes to your
voicemail without ringing, a department call rings your teammates and not you,
and a teammate cannot transfer a call to you. You can still place calls.

It applies to every tab and device you are signed in on, and it stays on until
you switch it off, however many calls you make in between.

## When you are busy

While you are on a call, nobody else can reach you: you are not sent a second
call. A call to your own number goes to your voicemail without ringing, and a
department call rings the teammates who are free. This starts as soon as you
dial out or start ringing for a call, and lasts until that call is over. It
includes the time the call is on hold, and the time you are handing it to a
teammate. There is no call waiting.

## Placing a call

The phone icon in the navbar ("Make a call") opens the dialer: a field to type a
number, a keypad, and recent contacts to dial in one click.

A call leaves from one of your **lines** — your own number, or a number
belonging to a department you are in. The dialer names the line under the number
field, and offers a dropdown when you have more than one. If you have none, it
says so and an administrator has to assign you one. There is no
deployment-wide caller ID: a call naming a line you may not use is refused.

Calling from inside a conversation or from a contact's row uses that thread's
line rather than asking.

If a call cannot be placed — you have no line to call from, the server refuses
it, or the phone is not ready — a notice takes the place of the call bar at the
bottom of the screen: "The call to {number} was not placed", and why. It stays
until you press **Dismiss**, or until your next call starts or one rings you. A
call that could not be placed says nothing about the phone itself, so the dot
stays as it was.

## Taking a call

An incoming call fills the screen: who is calling, and two buttons, decline and
answer. When the call is being handed to you by a teammate, the card says
"Transferred by {name}" instead of "Incoming Call".

The incoming call always comes in front. If the dialer is open when it starts
ringing, the dialer closes and keeps the number you were typing for the next
time you open it; it cannot be opened again while the call rings. The keyboard
focus moves to the incoming call itself, not to either button, so a key you
were typing elsewhere does nothing to the call: what you type when a call
arrives never answers it by accident. From the keyboard, Tab reaches decline
and a second Tab reaches answer; Enter or Space then presses the button.

The call rings every tab and device you have signed in, and the offer clears
everywhere once it is answered or the caller gives up. An unanswered offer
disappears on its own.

Decline means "not me", never "hang up on them". On a call to a department that
rings everybody at once, your teammates keep ringing and the caller only reaches
voicemail once the last of you has declined or let it ring out; on a department
that rings in a fixed order, declining passes the call to the next person
immediately instead of making the caller wait out your ring. Declining does not
take you off the phone: the next call still rings you. See
[Departments and routing](../admin/departments-and-routing.md#what-a-decline-does).

Turning down a call a teammate is handing to you is different: it goes back to
them, and they are told you declined.

## On a call

The call bar runs along the bottom of the screen, below the page rather than
over it, so the rest of the app (a conversation's message box, for one) stays
in reach during a call. On the left it says who the call is with: the caller's
number, or the number you dialed, and the contact's name above it when one of
your contacts has that number. A call a teammate transferred to you shows the
customer, not the teammate. Under that is the status line: "Connecting...",
the call's length, "On hold", "Transferring to {name}...", "Call ended".

The controls are in the middle and End on the right, each with its word under
its icon:

| Control | What it does |
|---|---|
| Mute | Stops sending your microphone. It then reads **Unmute** |
| Hold | Puts the other party on hold with hold music; neither of you can hear the other. It then reads **Resume** |
| Transfer | Hands the call to a teammate |
| Keypad | Opens the keypad above the bar, to send touch tones for phone menus |
| End | Hangs up |

The keypad stays open while you press keys, and closes when you press Keypad
again, press Escape or click anywhere else. It never covers the bar: Mute, Hold
and End take one click with it open.

End ends the call for the other party too: you are the only one talking to
them. Around a [transfer](#transferring) it takes only you off the call.

The navbar's "Make a call" still opens the dialer during a call, but a second
call cannot be placed until this one is over; the bar says so.

On a narrow screen the bar takes two rows: who the call is with above, the
controls below.

Hold is confirmed by the server before the bar changes, so a hold that does not
take says so rather than leaving you guessing.

## Transferring

Transfer opens a searchable list of teammates. Teammates who are on a call, in
do not disturb or offline are greyed out with the reason next to their name,
and cannot be picked; the list checks again every few seconds while it is open.
If somebody's status changed just as you picked them, the transfer is refused
and the bar says why.

Pick one and the call goes on hold while they are rung; your bar says
"Transferring to {name}..." and offers **Cancel**, which takes the call back.
You count as on a call until your side of it has hung up, so no other call
reaches you in the moment the teammate takes over.

You can also end the call on your side while the teammate is still being rung.
Only you leave: the other party stays on hold and your teammate keeps ringing.
If the teammate then does not take it, a caller reaches voicemail, and a number
you had dialed is hung up, because nobody is left to give the call back to.
Once the teammate has answered, the call is theirs, and nothing you do ends it.

The teammate sees an ordinary incoming call marked "Transferred by" you. If it
does not land — they decline, do not answer, or cannot be reached — the bar
tells you which, and you still have the call.

Transfer goes to a teammate only. Transferring to a department or to an outside
number, and warm transfer, are not built yet.

## Related

- [Voicemail and recordings](voicemail-and-recordings.md)
- [Departments and routing](../admin/departments-and-routing.md) — what decides who a call rings
