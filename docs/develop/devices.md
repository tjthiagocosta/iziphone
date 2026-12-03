# Devices

For developers. Explains what the API records about a phone the app is signed
in on, the two routes that keep that record true, how long a record lives, and
the care its push tokens need.

Nothing is sent to a device yet. This is the record a later part will read to
wake a phone for a call or tell it about a text; who is rung for a call does
not change.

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

## A device lives and dies with its session

The device row has a foreign key on its session with a cascading delete, so
the database removes it whenever the session row goes: signing out, a session
revoked from the sessions list or by "sign out everywhere else", a password
set through an access link (which clears every session), a password change
that revokes the other sessions, a deleted user, and Better Auth cleaning up a
session it finds expired. No code of ours has to remember it. A phone that can
no longer answer is never woken. See
[0049. A device belongs to the session that registered it](../decisions/0049-a-device-belongs-to-the-session-that-registered-it.md).

A session that expires is removed only when something reads it or cleans it
up, so its device can outlive the expiry for a while. Whatever sends to
devices reads only those whose session has not expired.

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

- `apps/api/src/devices/`: the routes and the service.
- `packages/dto/src/user/device.schemas.ts`: the request and answer shapes.
- `packages/db/prisma/schema.prisma`: the `Device` model and the
  `DevicePlatform` and `PushEnvironment` enums.

## Related

- [Architecture](architecture.md)
- [Reporting a security issue](security.md)
