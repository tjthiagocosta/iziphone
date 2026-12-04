# Devices

For developers. Explains what the API records about a phone the app is signed
in on, the two routes that keep that record true, how a phone is rung for a
call, which users count as having a phone that can be rung, how long a record
lives, and the care its push tokens need.

The only push sent to a device is a call offer, and only on a stack that
holds a push key (see [Call push](../operate/call-push.md)). Nothing is sent
for a text, a missed call or a voicemail yet.

## What a device is

A device is the phone a session is signed in on: one installed copy of the app,
as that session registered it. It is a row in `devices` with:

| Field | What it holds |
|---|---|
| `userId`, `sessionId` | The user, and the session that registered it. A session has one device at most. |
| `platform` | `IOS`, the only value today. |
| `callPushToken` | The address that wakes the app for a call. Required. |
| `notificationToken` | The address for ordinary notifications; null when the user has not allowed them. |
| `environment` | `SANDBOX` or `PRODUCTION`: which of Apple's push servers issued the tokens. A token works only on the servers that issued it. |
| `appId`, `appVersion` | The app's identifier (its bundle id) and version, as the app reports them. |
| `lastRegisteredAt` | When the app last registered it. |

Nothing else is kept: no device name, no model, no location, no advertising or
vendor identifier.

A push token identifies one installed copy of the app, so each token is held
by one device at a time. When a session registers a token another session's
device holds (the phone changed hands, or a sign-out never reached the API),
the token moves: that other device is removed in the same transaction.

## The routes

Both are under `/api/user`, so both need a session, and both act on the device
of the session making the request. There is no device id in the path: nobody
reaches another session's device through them, not even their own on another
phone.

- `PUT /api/user/devices/current` registers the session's device or brings it
  up to date. The app calls it at every launch, because its tokens can change
  (a restore, a reinstall). The body is `RegisterDeviceSchema` in `@repo/dto`:

  ```json
  {
    "platform": "IOS",
    "callPushToken": "<hex>",
    "notificationToken": "<hex>",
    "environment": "PRODUCTION",
    "appId": "com.example.phone",
    "appVersion": "1.4.2"
  }
  ```

  `notificationToken` is required and may be `null`. Tokens are hex, 16 to 512
  characters, and are stored in lower case. The same body twice is one row.
  The answer is `RegisteredDeviceSchema`: the device's id, platform,
  environment, app identifier and version, `hasNotificationToken` and
  `lastRegisteredAt`, never a token. A registration that loses a race with
  another for the same token answers 409, and the app registers again.
- `DELETE /api/user/devices/current` removes the session's device. It answers
  204 whether or not there was one. It is for an app that should stop being
  woken while its session stays signed in; signing out needs no call to it.

An invalid body is a 400 with the usual `{ error, message }` shape.

## How a phone is rung

When the call controller offers a call to users, it offers it on their open
sockets as always and asks the API to ring their phones:

```http
POST /internal/phones/ring
Authorization: Bearer <INTERNAL_API_TOKEN>
Content-Type: application/json

{
  "userIds": ["user-1", "user-2"],
  "offeredAt": "2026-12-03T12:00:00.000Z",
  "call": { "conversationUuid": "…", "from": "+15555550123", "to": "+15555550100", … }
}
```

The body is `RingPhonesRequestSchema` in `@repo/dto` (at most 100 users; an
invalid body is a 400), and `call` is the offer a connected softphone gets in
`incoming_call`. The API finds every device of those users **whose session
has not expired** and sends each one a push, all at once. It answers when
every push has settled, with `RingPhonesResponseSchema`:
`{ "devices": <how many it tried>, "sent": <how many the push service took> }`.
The answer is 200 even when every push failed, because the controller has
nothing to do about it. A stack with no push key answers
`{ "devices": 0, "sent": 0 }` without reading the database. Nothing is
retried: a ring is worth something only for the few seconds the call rings.

Each push is a VoIP push sent to the push servers the device's tokens came
from (its `environment`), with the topic `<appId>.voip`, priority 10, and an
expiry 10 seconds after it is sent, so a push that cannot be delivered in
time is dropped rather than delivered late. The payload is JSON:

```json
{
  "type": "call_offer",
  "version": 1,
  "offeredAt": "2026-12-03T12:00:00.000Z",
  "call": {
    "conversationUuid": "…",
    "from": "+15555550123",
    "to": "+15555550100",
    "callerId": "+15555550123",
    "routingType": "DEPARTMENT",
    "departmentId": "…",
    "departmentName": "Support",
    "userId": "…",
    "userName": "Alex Rivera",
    "transferredBy": { "userId": "…", "askFirst": true },
    "addedBy": { "userId": "…" }
  }
}
```

| Field | What it holds |
|---|---|
| `type` | Always `call_offer`. An app ignores a type it does not know. |
| `version` | `1`. It moves only if a field is removed or changes meaning. |
| `offeredAt` | When the controller made the offer, ISO 8601. |
| `call.conversationUuid` | The call. Answer, decline and the offer's withdrawal all name it. |
| `call.from`, `call.to` | The caller's number and the number they called. |
| `call.callerId` | The number to show for the caller, when it differs. Optional. |
| `call.routingType` | `DEPARTMENT` or `USER`: whether the number called is a department's or a person's. Optional. |
| `call.departmentId`, `call.departmentName` | The department the call came in for. Optional. |
| `call.userId`, `call.userName` | The person whose number was called. Optional. |
| `call.transferredBy` | Set when a teammate is handing the call over; `askFirst` when they are asking first. Optional. |
| `call.addedBy` | Set when the agent on the call is adding this user to it. Optional. |

Optional fields are left out, not sent as `null`. The offer's `metadata` is
never sent: it is an open record and a VoIP push may carry at most 5120
bytes. If a payload would still be larger, `departmentName` and `userName`
are left out; if it is larger even then, no push is sent and the API logs an
error. The rules are in `apps/api/src/devices/call-push.ts`.

**What the app does with it.** The system wakes the app and hands it the
payload, and the app must report a call to the system's call screen at once,
every time: the system may end an app that does not, and stop waking it.
It shows the caller from `call` without asking the stack, and then connects
to the call controller (`callControllerUrl` from
[server info](server-info.md)) with a realtime token from its session, reads
the offers still ringing it (`GET /api/voice/offers`), and answers or
declines as a softphone does. If the offer
is gone by then (somebody else answered, the caller hung up), the app ends
the call it reported. The same call may reach a phone by its socket and by a
push: `conversationUuid` is how the app tells.

**Why a ring is never cancelled by push.** Every VoIP push must be shown on
the system's call screen, so a push saying "stop ringing" would itself ring
the phone. There is none. A phone learns that a ring is over from the call
controller, once the app is awake and connected.

**What the push service's answer does.** The API logs device ids, user ids,
the push service's reason and its id for the push, never a token and never
the caller's number.

- Accepted: counted in `sent`.
- The device token is gone (`410`): the device is removed, unless the app
  registered it again after the moment the push service gives; with no
  moment given, it is removed.
- The token is wrong for the app or for the environment (`BadDeviceToken`,
  `DeviceTokenNotForTopic`): the device is removed too. A row that can never
  ring would keep its user looking reachable, and the app registers again at
  its next launch.
- The stack's own set-up is wrong (a `403` about the key, its id or the team,
  or a `400` about the request, such as a bad topic): logged once per ring at
  error level, naming the reasons. The devices are kept; every push fails the
  same way until an operator fixes the setting. There is no place in the
  admin console for it yet, so the log is where it shows.
- Anything that may pass (`429`, a `5xx`, a timeout, a lost connection):
  logged at warn for that device, and nothing else happens.

A device removed here is removed as `DELETE /api/user/devices/current` would:
only that row, as it was read before the push (one registered again in the
meantime stays), and never its session.

The sender keeps one HTTP/2 connection to each environment's push servers
and reuses it for as long as it lasts, because a stack rings rarely and the
push service wants connections kept. The connection has TCP keepalive on, so
whatever sits on the way keeps knowing it. A connection the push servers have
said nothing on for over a minute is checked with one HTTP/2 PING before it
carries a push, and so is one that left a push unanswered for five seconds:
it is kept if it answers within a second and replaced if not, the waiting
push going on the new one, still once. One that closes, fails or is told to
go away is replaced at the next push. It signs the token that proves the
stack holds the key once and reuses it, making a new one after fifty minutes.
It is `apps/api/src/push/`. Its tests run against a local HTTP/2 server
without TLS, so the encrypted connection to the push service is first
exercised by a real stack.

## Who has a phone that can be rung

The call controller cannot read the database, and has to know whether a user
it is about to offer a call can be reached by a phone. The API keeps a Redis
set of user ids, `phones:ringable` (`RINGABLE_PHONES` in `@repo/events`): every
user with at least one device whose session has not expired. On a stack with
no push key it is empty, and the key is absent.

The API rewrites the set whole, in one Redis transaction, so a reader sees
the old set or the new one and never one half written. It gives the set 60
seconds to live and rewrites it every 15 seconds, and also at once after a
device is registered or removed through `PUT` or `DELETE
/api/user/devices/current` and after a ring removed a device, so a phone
counts from the moment it registers. A rewrite that fails is logged and
fails nothing else; the next one repairs it. An API that stops leaves the set
to run out, and then no phone counts, which is right: a phone cannot answer
a call without the API.

A session that ends any other way (a sign-out, a revocation, a password set
through an access link, a deleted user, its expiry) takes its device with it
in the database, and its user leaves the set at the next rewrite: **up to 15
seconds later**. In that window the controller may still ask the API to ring
the user's phones, and the API finds no live device to ring. The rule is
`apps/api/src/devices/ringable-phones.ts`.

## A device lives and dies with its session

The device row has a foreign key on its session with a cascading delete, so
the database removes it whenever the session row goes: signing out, a session
revoked from the sessions list or by "sign out everywhere else", a password
set through an access link (which clears every session), a password change
through the auth library's own `/api/auth/change-password` with
`revokeOtherSessions` (no screen offers it today), a deleted user, and Better
Auth cleaning up a session it finds expired. No code of ours has to remember it. A phone that can
no longer answer is never woken. See
[0049. A device belongs to the session that registered it](../decisions/0049-a-device-belongs-to-the-session-that-registered-it.md).

A session that expires is removed only when something reads it or cleans it
up, so its device can outlive the expiry for a while. The ring and the
ringable set read only devices whose session has not expired.

## Care with the tokens

A push token is an address: whoever holds it can wake the phone it belongs to.
So our code never logs a token, a route never returns one, and an error never
quotes one; the database client's query log, on only in development, prints
what it is given, tokens included. The logs name the device by its id. The validation
messages say what is wrong with a token without quoting it, and a database
error that would quote one (a unique violation) is replaced before it reaches
the error handler, which logs what it does not recognise.

Registering a device is not an admin action, so it writes no audit entry, and
the routes have the API's ordinary rate limit.

## Where the code is

- `apps/api/src/devices/`: the routes and the service, the ring
  (`phone-ring.routes.ts`, `phone-ring.service.ts`, `call-push.ts`) and the
  ringable set (`ringable-phones.ts`).
- `apps/api/src/push/`: the push sender, its key and its connections.
- `packages/dto/src/calls/phone-ring.schemas.ts`: the ring's request and
  answer.
- `packages/dto/src/user/device.schemas.ts`: the request and answer shapes.
- `packages/db/prisma/schema.prisma`: the `Device` model and the
  `DevicePlatform` and `PushEnvironment` enums.

## Related

- [Architecture](architecture.md)
- [Call push](../operate/call-push.md) — the push key a stack needs to ring phones
- [Reporting a security issue](security.md)
- [0051. A stack rings its own phones with its company's push key](../decisions/0051-a-stack-rings-its-own-phones-with-its-companys-push-key.md)
