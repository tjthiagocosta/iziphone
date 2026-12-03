# Messaging

For agents. Covers the inbox, how a message reaches you, sending a text,
whether it arrived, and what the composer tells you when it will not let you
send.

## The inbox

The inbox is one list, newest first, of everything that happened on the lines
you can see: text conversations and calls together. Each row names the contact,
the line it was on, and a preview. Tabs narrow it: **All, Unread, Calls, Missed,
Voicemails, Messages**. "Show older" pages further back.

A message row opens the thread. A call row offers **Call back** instead, from
the line the call was on.

A call that was transferred names everyone who handled it in its preview, in
order: "Inbound · 2:31 · Alex → Jordan". It stays in the inbox of each of
them, so the agent who answered and handed it over still finds it. A call
sent to a teammate's voicemail ends its chain with that voicemail: "Inbound ·
2:31 · Alex → Jordan's voicemail", and is in the teammate's inbox too. Once the
message is in, the row reads as any voicemail does ("Voicemail · 0:13"), and
the card names who handled it. A call that was not transferred names nobody
in its preview, and the chain names agents only: a teammate or an outside
number added to the call was on it beside the agent, not after them, and is
named on the call's card instead.

An incoming call nobody answered is listed under **Missed**: the caller was
sent to voicemail, or hung up while it was still ringing, however short the
ring. One that left a voicemail is under **Voicemails** too. A call somebody
answered is never missed, even when it reaches voicemail later because a
transfer did not go through.

The length shown for a call is how long it was talked on: from the moment
somebody first answered, a teammate on an incoming call or the number you
dialed on an outgoing one, until the call ended, time on hold and transfers
included. Ringing does not count: a call nobody answered, one that went to
voicemail included, was talked on for no time at all. A voicemail's row shows
the length of the message itself instead, "Voicemail · 0:13", and just
"Voicemail" until its length is known.

Not every sender is a person with a phone number. Delivery notices, one-time
codes and alerts arrive from a short code such as 55501, or from a name such as
EXAMPLECO. They land in the inbox as their own threads, named by whatever the
carrier sent. A short code can be answered; a name cannot, and the thread says
so instead of offering a composer. Neither can be called, so the call button on
those threads and contacts says there is no number to call.

Conversations are per line: the same person messaging two of your numbers is two
threads, each labelled with its line. Text conversations on a number are shared
with everyone who works that line, so a teammate can pick up where you left off.
A department page shows the same inbox scoped to that department's line.

When an administrator gives a number to somebody else, its conversations stay
with whoever had it. You keep reading the threads from your time on the number
but can no longer send from it; the new owner starts with none of them, and
anything the contact sends afterwards goes to the new owner. A message you are
sending at the moment the number changes hands is not sent, and the error says
so: "This number changed hands while the message was being sent; nothing was
sent". If the number is taken from everybody at that moment, the error says
"This number is no longer assigned to anyone; nothing was sent".

Sending again after an error, with the same text still in the box, does not
send it twice, except after a failure the provider could not answer for (see
below). If the first attempt did go out and you can still send from the number,
it is shown in the thread it was filed in, even when the number has changed
hands in between. If that thread is one you can no longer read, because you
were taken out of the department it belongs to in the meantime, the retry is
refused: "This message was already sent from this number, in a conversation you
can no longer see; it was not sent again". If you can no longer send from the
number at all, the retry is refused and nothing more is sent.

A message that failed is different: it stays in its thread, marked as failed
with the reason, and sending the text again after that sends it as a new
message. That holds even when the failed attempt sits in a thread you can no
longer read: you are not shown the failure, and the retry goes out as a new
message instead of being refused. When the failure is that the provider could
not be reached or did not answer, the first attempt may have gone out all the
same, and the contact then gets the text twice.

## When a message arrives

A message shows up on its own; you do not have to reload. A sound plays, and the
browser tab counts the conversations you have not read yet — `(3) iziphone -
Business Phone System` — so you can see there is something waiting while you are
on another tab or in another window. The count is everything you can see,
whichever tab or line the inbox is filtered to, and it goes back to the plain
title once you have read them all. On a line several of you work, a teammate
reading a conversation clears it for everybody, but your tab catches up only
when the next message arrives or an open inbox next refreshes itself, which is
within a couple of minutes.

The thread you are reading makes no sound: the message appears in front of you
instead. Nothing sounds for a message of your own being delivered, and a run of
messages arriving together is one sound rather than a string of them.

Browsers refuse to play a sound on a page nobody has clicked yet, so a tab you
opened and left alone stays silent until the first time you use it. The tab
count still tells you.

A conversation that could not open because the server was busy or out of
reach for a moment shows why, then opens by itself once the server answers
again, without a reload. The same goes for your departments in the sidebar,
which say they could not be loaded rather than that you are in none. A
conversation that does not exist, or that you may not read, is not tried
again.

## Sending

Replying in a thread always sends from that thread's line — there is no sender to
choose. **New message** asks for the line to send from (only numbers that can
send texts are listed) and who to send to, by name or by full number.

Messages can be up to 1600 characters. Enter sends, Shift+Enter starts a new
line.

A picture someone texts you (JPEG, PNG, GIF or WebP) shows inside the
message it came with; select it to open it full size in a new tab. Any other
file shows as a label with its type and, when known, its size, for example
"Attachment · PDF · 240 KB"; it cannot be opened from the thread yet. A
picture whose file cannot be fetched shows its label instead. A received file
has no name, so its label starts with "Attachment". Sending an attachment is
not available in the app yet.

## Whether a text arrived

Each text you send says under it where it is:

- **Sending…** — Twilio has not handed it to the carrier yet: it is queued,
  on its way, or the app has not heard back from Twilio.
- **Sent** — Twilio handed it to the carrier. It stays "Sent" until the carrier
  reports it delivered, and some carriers never do; after ten minutes, hovering
  over it says so: "The carrier has not confirmed delivery. Some carriers never
  do."
- **Delivered** — the carrier reported it reached the phone. Nobody reports
  whether it was read, so the app never says so.
- **Message failed**, in red — the text was never sent. Twilio refused it, for
  good or only for the moment (it was too busy, or had trouble of its own), or
  took it and could not send it, or it never reached Twilio, for example
  because the contact had opted out.
- **Undelivered**, in red — the text was sent, and the carrier reported it did
  not deliver it.
- **Status unknown** — ten minutes after you wrote it, the text still reads
  "Sending…": nothing has confirmed it was sent. It does not mean it failed.
  If it matters, ask the contact another way. The app keeps asking Twilio in the
  background for a week, and the text changes if an answer comes.

A failed or undelivered text says what kind of failure it was, then what you
can do, for example "Undelivered · Spam content" followed by a sentence on
what to change. The kinds are:

- **Invalid recipient** — the number cannot take this text: the phone is off
  or out of reach, the number is unknown, a landline, not a mobile number, or
  blocks the message, or the contact opted out (they have to text START to the
  line before they can receive texts from it again).
- **Invalid number configuration** — the line cannot text that number: texting
  that region is not enabled on the Twilio account, the line cannot reach that
  number, or the line is not registered for business texting yet. An
  administrator has to fix these.
- **Spam content** — the carrier filtered the text as unwanted. Change the
  wording and try again.
- **Server failure** — Twilio could not take the text at that moment. Wait a
  moment and try again. When Twilio did not answer at all, the text may or may
  not have gone out, so check with the contact before sending it again.
- **Rejected** — the carrier gave no reason, or one the app does not know; the
  app shows what Twilio said, or its error number when it said nothing else.

A thread left open changes by itself when a status arrives, or when a text
turns ten minutes old; you do not have to reload.

In the inbox, a conversation whose last text failed says so in red before its
preview, for example "Undelivered: Your order is ready" or "Message failed:
Your order is ready", so you can see it without opening the thread.

There is no button to send a failed text again. Send it again from the composer
if you want to; it goes out as a new message.

## When you cannot send

The composer is disabled with the reason above it:

- "This sender cannot receive replies." — the thread is with a service that texts from a name rather than a number, and the carrier has no address to send an answer to. The messages are kept; nothing can go back.
- "This contact has opted out of messages from this number." — they replied STOP. Nothing more can be sent to them from this line.
- "You cannot send from the number this conversation is on." — the line is not one of yours.
- "This number has changed hands since this conversation. Start a new message to write from it." — the number moved to somebody else since this thread, for example from one of your departments to another. The thread stays readable; write to the contact with **New message** from the number, which goes to its current owner's thread.
- "This number cannot send text messages." — the line has no SMS capability.

A message the provider rejected appears in the thread in red as "Message
failed" with the reason, so you can see it did not go out rather than assuming
it did (see [Whether a text arrived](#whether-a-text-arrived)).

## Contacts

**Contacts** lists everyone you have called or messaged, searchable by name or
number, with a chip per conversation line and a call button. Contacts are created
by calling or messaging somebody; there is no form to add one.

If you can see two conversations with a contact on the same number, because the
number changed hands and you can read both owners' threads, each chip also
names its owner, for example "Main · Sales" and "Main · Support". Only the
current owner's can be replied in.

## Related

- [The softphone](softphone.md)
- [Permissions and roles](../admin/permissions-and-roles.md)
