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

Click the dot to turn **Do not disturb** on, under "Do not disturb for": for
**30 minutes**, **1 hour**, **2 hours**, **4 hours**, **24 hours** or **1
week**, or **Until you turn it off**. While it is on, the dot is red and no
call is offered to you: a call to your own number goes to your voicemail
without ringing, a department call rings your teammates and not you, and a
teammate cannot transfer a call to you. You can still place calls.

The dot and the menu say until when, in your own time: "until 3:45 PM" for
later today, "until Thu 3:45 PM" for another day this week, the date as well
for a week from now, or "until you turn it off". Choosing another length
while it is on starts it again from now, and **Turn off do not disturb**
ends it at once.

When a length runs out, do not disturb is off: calls reach you again from
that moment, and within half a minute the dot turns green on every tab and
device. One turned on until you turn it off stays on however many calls you
make in between. Either way it applies to every tab and device you are
signed in on. It is not kept across a restart of the server's call state: if
that is wiped, do not disturb is off for everybody.

Your teammates see only that you are in do not disturb, never until when.

## When you are busy

While you are on a call, nobody else can reach you: you are not sent a second
call, unless call waiting (below) is on. A call to your own number goes to
your voicemail without ringing, and a department call rings the teammates who
are free. This starts as soon as you
dial out or start ringing for a call, and lasts until that call is over. It
includes the time the call is on hold, and the time you are handing it to a
teammate.

### Call waiting

**Settings → Calls** (the menu under your initials) has a **Call waiting**
switch, off by default: "Let calls to your own number ring while you are on a
call." With it on, a call to your own number rings you as a second call while
you are on one, instead of going to your voicemail. It is yours alone: nobody
else, an administrator included, can change it. It covers your own number only;
whether a department's calls ring you while you are busy is the department's
own call waiting setting, which an administrator sets. Do not disturb still
holds back every call.

A second call rings you only while you are on exactly one call that you can
put on hold: you are the one talking on it, and no transfer, ask or add of
someone still ringing is going on. You are never rung for a third call.
Answering the second call holds the first: its other party hears hold music,
and the first call does not hear you, or record you, while you talk on the
second. Declining stops your ring only, as for any call. You can switch back
to the first call at any time, which holds the second the same way; if the
first cannot come back, you stay talking on the second. When the
call you are talking on ends, the other stays on hold until you bring it back;
it never comes back by itself. Both calls stay in the window you answered in:
another window of yours cannot answer a second call. While a call is on hold
this way, it can only be brought back or ended.

The second call shows as the incoming call card over the call you are on,
with a quieter sound than a ring: one short beep every few seconds. Its green
button is **Hold and answer**; **Decline** stops your ring only. If the call
you are on cannot be put on hold just then, the card says why ("The call you
are on cannot be put on hold right now", "You are already on two calls") and
you can press again. If you press **Decline** after **Hold and answer**, or
the answer gets no reply, the call you were on comes back by itself; should
that fail, it waits in the row described below, with **Resume**.

Once you answer, the call you held moves to a row of its own above the call
bar, "(name) · On hold", with **Resume** and **End**. **Resume** brings that
call back and holds the one you were talking on in its place, so the two
change places; press it again to change back. **End** ends the call on hold
and leaves the other alone. Mute, Hold, Transfer, Add, Keypad and End on the
call bar act on the call you are talking on. When that call ends the call bar
goes and the row stays, until you press **Resume**. The row also stays if the
second call never connects, so that you can bring the first back. If Resume
cannot bring a call back, the row says why and both calls stay as they were.

A second call answered in a window that does not carry your call is refused,
and its card says "You are on a call in another window": answer it in that
window instead. Decline works from any window.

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
"Transferred by {name}" instead of "Incoming Call"; when they want to talk to
you before they hand it over, it says "{name} is asking to transfer this call
to you" (see [When a teammate asks you first](#when-a-teammate-asks-you-first));
when a teammate is bringing you into a call they are on, it says "{name} is
adding you to a call" (see [Adding someone to a call](#adding-someone-to-a-call)).

The incoming call always comes in front. If the dialer is open when it starts
ringing, the dialer closes and keeps the number you were typing for the next
time you open it; it cannot be opened again while the call rings. The keyboard
focus moves to the incoming call itself, not to either button, so a key you
were typing elsewhere does nothing to the call: what you type when a call
arrives never answers it by accident. From the keyboard, Tab reaches decline
and a second Tab reaches answer; Enter or Space then presses the button.

The call rings every tab and device you have signed in, and everybody the
call is for at the same moment. A phone you are signed in on that the server
can ring is rung by a notification, even with no tab open, so you are not
offline for calls while you have one; whichever of your phone and your tabs
answers first has the call. The ring you hear is played by the page, so a
tab you have not clicked or typed in since it loaded shows the call without
the sound: browsers do not let a page make sound before that.

Press answer and the card says "Connecting..." while your phone joins the
call, then gives way to the call bar. If a teammate pressed answer just
before you, the card says "{name} is answering" and stays: once they are on
the call it closes by itself, and if they do not make it within a few seconds
you can press answer again. "You are answering in another window" means the
same about your own other tab or computer. If the call was taken or the caller
hung up in the moment before you pressed, the card just closes.

The card closes everywhere as soon as the call is answered, the caller gives
up, or your ring runs out. A tab that was offline when that happened catches
up when it reconnects, and one that comes back while a call is still ringing
you shows it.

Decline means "not me", never "hang up on them". On a call to a department that
rings everybody at once, your teammates keep ringing and the caller only reaches
voicemail once the last of you has declined or let it ring out; on a department
that rings one person at a time (in a fixed order, round robin or longest
idle), declining passes the call to the next person immediately instead of
making the caller wait out your ring. Declining does not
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
the call's length, "On hold", "Transferring to {name}...", "Asking
{name}...", "On hold · talking to {name}", "Sending to {name}'s
voicemail...", "Adding {name}...", "Call transferred", "Call ended".

The controls are in the middle and End on the right, each with its word under
its icon:

| Control | What it does |
|---|---|
| Mute | Stops sending your microphone. It then reads **Unmute** |
| Hold | Puts the other party on hold with hold music; neither of you can hear the other. With somebody you added on the call, it holds them too. It then reads **Resume** |
| Transfer | Hands the call to a teammate, at once or after asking them first, or sends the other party to a teammate's voicemail. While you talk to a teammate you asked, **Complete** takes its place and hands them the call, and **Send to voicemail** sits beside it |
| Add | Rings a teammate or a number to join the call while you talk on |
| Keypad | Opens the keypad above the bar, to send touch tones for phone menus |
| End | Hangs up |

The keypad stays open while you press keys, and closes when you press Keypad
again, press Escape or click anywhere else. It never covers the bar: Mute, Hold
and End take one click with it open.

End ends the call for the other party too: you are the only one talking to
them. Around a [transfer](#transferring) it takes only you off the call, and
while you talk to a teammate you asked first it hands them the call. With
somebody you [added](#adding-someone-to-a-call) on the call, it ends the call
for all of them.

The navbar's "Make a call" still opens the dialer during a call, but a second
call cannot be placed until this one is over; the bar says so.

On a narrow screen the bar takes two rows: who the call is with above, the
controls below.

Hold is confirmed by the server before the bar changes, so a hold that does not
take says so rather than leaving you guessing.

## Transferring

Transfer opens a searchable list of teammates. Teammates who are on a call, in
do not disturb or offline show the reason next to their name and cannot be
rung; the list checks again every few seconds while it is open. If somebody's
status changed just as you picked them, the transfer is refused and the bar
says why.

Picking a teammate asks how to transfer: **Transfer now** hands the call over
as soon as they answer, **Ask first** lets you talk to them before you do, and
**Send to voicemail** has the other party leave them a message instead.
Transfer now has the keyboard focus, so Enter takes the usual way; **Back**
returns to the list. A teammate who cannot be rung can still be picked, and
then only **Send to voicemail** and Back are offered, with Send to voicemail
focused.

### Transfer now

The call goes on hold while the teammate is rung; your bar says "Transferring
to {name}..." and offers **Cancel**, which takes the call back. You count as on
a call until your side of it has hung up, so no other call reaches you in the
moment the teammate takes over.

You can also end the call on your side while the teammate is still being rung.
Only you leave: the other party stays on hold and your teammate keeps ringing.
If the teammate then does not take it, a caller reaches voicemail, and a number
you had dialed is hung up, because nobody is left to give the call back to.
Once the teammate has answered, the call is theirs, and nothing you do ends it.

The teammate sees an ordinary incoming call marked "Transferred by" you. If it
does not land — they decline, do not answer, or cannot be reached — the bar
tells you which, and you still have the call.

### Ask first

The call goes on hold and the teammate is rung, as for Transfer now, but your
bar says "Asking {name}..." with **Cancel**. Hold, Transfer and Add wait until
the ask is over. Ending the call here is the same as for Transfer now: only
you leave, and a teammate who then answers has the call.

Once the teammate answers, the two of you talk alone. The other party stays on
hold, hears the hold music and neither of you. Your bar still names the other
party, and its status line reads "On hold · talking to {name}". Mute and the
keypad work as on any call. Then:

- **Complete**, in Transfer's place, hands the call over. The bar reads
  "Transferring to {name}..." until the server confirms, then "Call
  transferred", and your side of the call ends. If the server turns it down,
  the bar says why and you are still talking to your teammate. If no answer
  comes, the bar says the transfer could not be confirmed: press Complete
  again, or Cancel.
- **Cancel** takes the call back: your teammate's side is hung up, the other
  party comes off hold, and the bar says nothing more.
- **Send to voicemail**, beside Complete, sends the other party to your
  teammate's voicemail instead of handing them the call. You and your teammate
  both leave the call, as described [below](#send-to-voicemail). If the
  server turns it down, the bar says why and you are still talking to your
  teammate. If no answer comes, the bar says "Sending the call to voicemail
  could not be confirmed. Send it again, or cancel it to take the call
  back.": the other party may already be on their way, and then your side
  ends as "Call transferred"; if you are still talking to your teammate,
  press Send to voicemail again, or Cancel.
- **End** hands the call over too. You leave; your teammate stays with the
  other party.

Send to voicemail is there only once your teammate has answered; while they
are still being rung, Cancel first.

If your teammate hangs up before you complete, the bar says "{name} left the
call" and the call is yours again, off hold. If they turn it down while it
rings, or do not answer, the bar says so as for Transfer now.

Where calls are recorded, what the two of you say while the other party waits
is on the call's recording.

### Send to voicemail

Nobody is rung. The other party hears "Please leave a message after the tone."
and leaves your teammate a message; neither the line's greeting nor anything
the teammate recorded is played. It works for any teammate, also one who is
on a call, in do not disturb or offline, since nothing reaches them until they
look at their calls. It works on calls you placed as well as calls you
answered.

Your bar says "Sending to {name}'s voicemail..." with nothing to cancel, and
your side of the call ends as after a transfer: the bar says "Call
transferred". If the other party could not be sent to voicemail, the bar says
why, the call ends for them as if they had hung up, and your bar says "Call
ended"; the call is still in your teammate's history, with no message on it.
Sent from an ask, your teammate's side ends too, and their bar says "Call
ended". If the teammate is no longer on the team, the bar says "{name} is no
longer on the team" and the call stays yours. If iziphone cannot check the
teammate at that moment, the bar says why, nothing happens to the call and you
can try again. If no answer comes, the bar says "Sending the call to voicemail
could not be confirmed. If you are still on the call, try again.": the other
party may already be on their way, and then your side ends as "Call
transferred"; if the call is still yours, send it again from Transfer.

The call stays answered, not missed, and its length counts the message: it
runs until the call ends, when the message is recorded or the other party
hangs up, whichever comes first. In your call history it names you and the
teammate whose voicemail it went to ("Answered by Alex, sent to Jordan's
voicemail"; see [Voicemail and recordings](voicemail-and-recordings.md#where-they-are));
the call is in their history too, and they can play the message.

### When a teammate asks you first

The card reads "{name} is asking to transfer this call to you", over the
number of the person waiting. Answer it and you talk to your teammate alone:
your bar names the person waiting, its status line reads "On hold · talking to
{name}", and you have Mute, the keypad and End. Hold, Transfer and Add are not
there yet: the call is still your teammate's. End takes only you off it, and
your teammate is told you left.

When your teammate completes the transfer, or hangs up while you talk, the
call becomes yours: Hold, Transfer and Add appear, the status line shows the
call's length, and the bar says "{name} transferred the call to you". The
person waiting normally comes off hold as it changes hands; if they did not,
the bar shows the hold and Resume brings them back. If your teammate takes
the call back instead, your side ends and the bar says "Call ended". A
teammate who leaves while you are still being rung leaves the call to you the
same way once you answer.

Transfer goes to a teammate only. Transferring to a department or to an outside
number is not built yet.

## Adding someone to a call

**Add** brings one more person into the call: a teammate, or an outside
number. It opens the same kind of list as Transfer, with a search field that
also takes a number; once what you type reads as a phone number, the list
offers "Call {number}" at the top. Teammates who are on a call, in do not
disturb or offline show the reason, as they do for a transfer, and are greyed
out: an add rings them, so they cannot be picked.

Nobody is put on hold while they ring: you and the other party talk on, and
the status line says "Adding {name}..." with **Cancel** next to it, which
stops the ring. If they decline, do not answer or cannot be reached, the bar
says which and the call goes on as it was. If the add is refused before
anything rings — the teammate just went on another call, say — the bar says
why.

Once they answer, the bar names everybody you are talking to, "Morgan Pike
and Jordan Hale" for example, and a small button with a count, "People on
this call", opens the list: the other party, the teammate or number you
added, and you, marked "You". **Remove** on the added person's row takes them
off the call without ending it for anybody else. The bar does not say they
left when you removed them; it does when they hang up themselves.

One person at a time: while somebody you added rings or is on the call, Add
is greyed out, and so is Transfer, which comes back once they are off the
call. Hold waits until they have answered, and then holds everybody you are
talking to. Nobody can be added to a call on hold.

If the other party hangs up, the bar says so and you and the person you added
stay on the call together until one of you leaves.

### When a teammate adds you

The card reads "{name} is adding you to a call". Answer it and you join the
conversation already under way. Your bar names the other party and the
teammate who added you, and the list shows the three of you. You can mute,
use the keypad and end your side of the call; End takes only you off it.
Hold, Transfer and Add are not there, and nobody can be removed from your
list: the call stays your teammate's. If they call the add off, or it stops
ringing before you answer, the card goes away.

When your teammate puts the call on hold, you hear the hold music too, and
your bar's status line reads "On hold" with the call's length, as theirs
does. When they resume, it goes back to the call's length.

## Related

- [Voicemail and recordings](voicemail-and-recordings.md)
- [Departments and routing](../admin/departments-and-routing.md) — what decides who a call rings
- [0040. A second call waits behind the first](../decisions/0040-a-second-call-waits-behind-the-first.md) — call waiting
