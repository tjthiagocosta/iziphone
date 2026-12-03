# Departments and routing

For the administrator of a deployment. Covers what a department is, who it rings,
and the settings that decide how an inbound call is handled.

A department owns one or more phone numbers and has members. An inbound call to
one of its numbers rings the members who can take it, and goes to voicemail when
nobody answers.

## Members

**Admin → Departments → the department → Agents** adds and removes members.
Membership is edited here, not from the user's own page, because the order of the
members is part of the department's routing.

Membership also decides who may call out from the department's numbers: the
people a number rings are the people who may use it as caller ID.

### Active and inactive members

Each member in the list has an **Active** switch, on when they join.
Inactive members are not rung for this department's calls: they are left out
of a ring of everyone and skipped in the one-at-a-time orders, whatever the
ring order. Everything else about their membership stays as it was: they still
see the department's conversations and calls, may still place calls and send
texts from its numbers, and keep their place in the list and in the member
order, so switching them back on puts them where they were. Only an
administrator changes it, and each change is in the audit log.

It is per department: somebody in two departments can be active in one and
inactive in the other. It does not stand in for do not disturb, which an agent
switches for themselves and which holds back every call whatever their
activity; turning a member active never rings somebody who is in do not
disturb. The reasons are in
[0043. A member can be left out of a department's ring](../decisions/0043-a-member-can-be-left-out-of-a-departments-ring.md).

## Numbers

**Admin → Phone Numbers** buys numbers from Twilio and assigns them to a user or
a department; [Phone numbers](phone-numbers.md) covers buying, moving, the
reserve and releasing. A department's **Phone Numbers** tab lists what it owns.
Deleting a department moves its numbers to the reserved pool, where they keep
costing their monthly fee until they are assigned again or released.

A number has one owner at a time. Adding a number to a user or a department
succeeds only while nobody holds it; if another administrator got there first,
yours is refused with a message that the number may be unavailable, and
nothing changes. In the phone number editor, a save that lands at the same
moment as another administrator's assignment or release is refused with a
message to reload and try again. The editor does not check what the number
looked like when you opened it, though: reload it before changing an
assignment somebody else may have changed while you had it open.

### When a number changes hands

Text conversations stay with whoever held the number when they happened. Moving
a number to somebody else — another user, another department, between a user
and a department, or out to the reserved pool and later to a new owner — does
not move its conversations with it:

- The new owner starts with a clean line. They do not see the previous owner's
  threads, and a contact who texts the number again, or whom they text, starts a
  new thread that is theirs.
- The previous owner keeps their threads and can read them as before, but can
  no longer send from the number.
- Somebody who can see both, such as a member of the old and the new
  department, sees two threads with the same contact on that number and can
  reply only in the new owner's. Their contacts list names each thread's owner.
- Giving a number back to a previous owner carries on their own threads on it;
  what was written while somebody else had it stays with that somebody.
- A number in the reserved pool receives no texts: a message sent to it while it
  is unassigned is not shown to anybody.
- A contact who opted out of the number (replied STOP) stays opted out whoever
  holds it.

Call history works the same way: each call is kept against the user or
department it reached at the time, and stays visible to them, and to every
agent who answered, placed or was transferred the call. A thread lists
the calls with its contact on its number that the reader can see, though, not
only its owner's. Supervisors and administrators see every call, so they find
the previous owner's calls with that contact in the new owner's thread, though
not the previous owner's texts. So does somebody who can see both owners'
threads.

The reasons are in
[0011. A line's history stays with the owner it was written under](../decisions/0011-a-lines-history-stays-with-the-owner-it-was-written-under.md).

Each number's Twilio webhooks have to point at this deployment — see
[Twilio configuration](../operate/twilio.md).

## Business hours

The **Business Hours** tab sets, per day of the week, whether the department is
open and between which times. The **Routing** tab carries the timezone they are
interpreted in, and a **24/7** switch that ignores them entirely.

## Routing

The **Routing** tab decides what happens to a call:

- **Open hours**: the ring order, one of the four below.
- **Ring duration**: how long to ring, from 10 to 45 seconds, before falling
  through to voicemail or the next option. In the three orders that ring one
  member at a time, it is how long each member rings before the next.
- **Call waiting**: only with **Ring all agents simultaneously**; see below.
- **Closed hours**: send to voicemail, or forward to an external number.
- **Voicemail greeting**: what a caller hears before the beep. See [Voicemail greeting](voicemail-greeting.md).

### Ring orders

| In the console | What it does |
| --- | --- |
| **Ring all agents simultaneously** | Every available member rings at once; the first to answer takes the call. |
| **Ring agents in order** (fixed order) | One member at a time, in the order you set, starting with the first member on every call. |
| **Round robin** | One member at a time, in the order you set, but each call starts with the member after the one the previous call started with, so the first ring takes turns. |
| **Longest idle** | One member at a time, starting with whoever has gone the longest since the end of the last call they talked on. The order you set only breaks ties. |

Fixed order and round robin share one member order: **View and edit order**,
under the chosen option, sets it, and changing it applies to both. Longest
idle does not offer it, but still uses the order last saved to break ties.

In the three one-at-a-time orders, each available member is rung once per
call, for the ring duration, and a member who is on a call, in do not disturb
or offline is skipped (see below). When the last of them has not answered, the
call follows the department's fallback: the caller goes to voicemail, as they
do when nobody answers a ring of all members at once.

**Round robin** keeps its place per department. The first call after the
order is set starts with the first member, the next call with the second, and
so on, wrapping round to the first after the last. The turn runs over the
whole member order: a member who cannot be rung (inactive, offline, busy or in
do not disturb) is passed over to the next one down, but still uses up their
turn, so the call after starts with the member after them as usual. Adding or
removing a member, or saving a new order, starts the turns again from the
first member. Switching a member active or inactive does not. Two calls that
arrive at the same moment take different turns.

**Longest idle** looks at the members who can be rung when the call arrives
and rings first whoever's last call ended the longest ago. A call counts when
the member talked on it: one they answered, placed and somebody answered, or
were transferred or added to. A ring they let run out or declined does not
count, nor does a call they placed that nobody answered, nor the time they
spent offline or in do not disturb. A member with no call on
record counts as idle the longest. Members who tie, such as two who have never
taken a call, are rung in the member order.

Both are kept by the call controller in Redis, like do not disturb. Restarting
Redis with its data cleared starts round robin again from the first member and
forgets every member's last call, so for a while longest idle rings in the
member order. The reasons are in
[0041. Ring orders, and ringing before the hold music](../decisions/0041-ring-orders-and-ringing-before-the-hold-music.md).

### What the caller hears

While the first member or members are being rung, the caller hears a ringing
tone. If that ring ends unanswered and the call moves on to the next member,
the caller hears the hold music until somebody answers or the call goes to
voicemail. This is the same in every ring order and for a call to a user's
own number. A call forwarded to an external number keeps its hold music
throughout.

### Call waiting

With **Ring all agents simultaneously** chosen, a **Call waiting** switch
appears under the ring orders, off by default: "When every member is on a
call, ring them anyway as a second call." With it on, a call that finds no
member free rings the members who are on a call, as a second call they can
take while they hold the first. Members in do not disturb, offline or
inactive are still left out. It does nothing with the one-at-a-time orders;
choosing one hides the switch but keeps its value, so choosing ring everyone
again brings it back as it was. Changing it is in the audit log like the
other routing settings.

A member is rung as a second call only while they are on exactly one call
they can put on hold: they are the one talking on it, and no transfer, ask or
add of someone still ringing is going on. A member on two calls is never rung.
Whether anybody is free is decided when the call comes in: a member who
finishes a call while the busy members ring is not rung for it. A member who
answers holds their first call, and switches between the two themselves (see
[the softphone](../use/softphone.md#call-waiting)).

A member on a call sees the second call over it, with **Hold and answer**
and **Decline**; if nobody answers within the ring duration, the caller goes
to voicemail as for any call.

### Who is rung

A call rings only the members who can take it. A member is left out when:

- **offline**: no softphone of theirs is connected and they are signed in on
  no phone the server can ring. A member signed in on such a phone is rung on
  it as well, by a notification, and one whose phone is switched off or out
  of coverage still rings out the full ring duration before the call moves
  on;
- **in do not disturb**: they switched it on from the softphone;
- **busy**: they are already on a call, placing one, or being rung for another.
  A call on hold still counts.
- **inactive**: an administrator switched off their **Active** switch in this
  department (see [Members](#active-and-inactive-members)).

With **all members at once**, everybody else rings. With **fixed order**,
**round robin** or **longest idle**, the call skips to the next member without
ringing the one left out. If nobody can take it, the caller goes to voicemail
at once, as if nobody had answered.
Nothing holds the caller in a queue, and a busy member is sent a second call
only with [call waiting](#call-waiting) on.

A call to a user's own number follows the same rule. If they are busy or in do
not disturb, the caller goes straight to their voicemail and is told the person
is unavailable, with no ring and no busy tone, unless the user turned their own
call waiting on and is busy on one call they can put on hold.

Do not disturb is kept by the call controller in Redis, not with the user's
settings. It stays on until the user switches it off, but restarting Redis with
its data cleared turns it off for everybody. See
[0012. Call availability belongs to the controller](../decisions/0012-call-availability-belongs-to-the-controller.md).

### What a decline does

Declining means "stop ringing me". It never hangs up on the caller:

- **All members at once**: the person who declined stops ringing; everybody else
  keeps ringing. The caller goes to voicemail only once every member who was
  rung has declined or let it ring out.
- **Fixed order, round robin and longest idle**: the decline moves the call
  on to the next member straight away, without waiting out the ring duration.
  After the last member the caller goes to voicemail, exactly as an unanswered
  ring does.

Declining changes nothing about the member's availability: they are still rung by
the next call. To stop calls altogether they switch on do not disturb. A decline
is only accepted from somebody the call is actually ringing.

A call being handed over is different: if the teammate a
[transfer](../use/softphone.md#transferring) is ringing declines it, the
other party goes back to the agent who started the transfer.

## The routing cache

Routing is answered from a Redis snapshot the API writes, so an inbound webhook
never waits on the database. Changing a department, a phone number or a user
refreshes the snapshot; if the key is missing, the call controller asks the API
directly. The snapshot's lifetime is 24 hours by default
(`DEPARTMENT_CACHE_TTL_SECONDS`).

## Related

- [The softphone](../use/softphone.md) — what a ringing member sees
- [Voicemail greeting](voicemail-greeting.md)
- [0001. Two services, one database](../decisions/0001-two-services-one-database.md) — why routing is cached
- [0012. Call availability belongs to the controller](../decisions/0012-call-availability-belongs-to-the-controller.md) — who counts as busy, and why
- [0040. A second call waits behind the first](../decisions/0040-a-second-call-waits-behind-the-first.md) — when a busy member is rung anyway
