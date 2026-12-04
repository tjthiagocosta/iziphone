# Call push

For whoever runs a stack. Covers the push key that lets a stack ring the
phone app for a call, where it comes from, the three settings that hold it,
what happens without them, and how to tell it works.

## What it is

A phone with the app signed in is rung for a call by a push: a short message
the stack sends through Apple's push service, which wakes the app even when
it is closed and puts the call on the phone's call screen. Only the stack
sends it, and to send it the stack needs the **push key** of the company
whose app it is.

Each company publishes its own copy of the app, under its own name and its
own Apple developer account. The push key comes from that same account, and
only that company's stack holds it. There is no shared key and no service in
between. See
[0051. A stack rings its own phones with its company's push key](../decisions/0051-a-stack-rings-its-own-phones-with-its-companys-push-key.md).

## Getting the key

In the company's Apple developer account (the one the app is published
under):

1. Open **Certificates, Identifiers & Profiles**, then **Keys**, and create a
   key with the **Apple Push Notifications service (APNs)** enabled. If the
   account offers a choice of environment for it, choose both sandbox and
   production.
2. Download the key file, a `.p8` file. It can be downloaded once; keep it
   where the company keeps its other secrets.
3. Note the key's **Key ID**, ten letters and digits, shown with the key.
4. Note the account's **Team ID**, ten letters and digits, shown in the
   account's membership details.

One key serves every app of the team and both environments, so the same
three values work for a development build and the published app.

## The settings

All three, or none. They are read by the API only; the call controller never
holds the key.

| Variable | What it holds |
|---|---|
| `APNS_KEY` | The text of the `.p8` file, `-----BEGIN PRIVATE KEY-----` to `-----END PRIVATE KEY-----`. Real line breaks work; on one line, write each line break as the two characters `\n`. |
| `APNS_KEY_ID` | The key's 10-character Key ID. |
| `APNS_TEAM_ID` | The 10-character Team ID of the account the key belongs to. |

The API refuses to start with only one or two of them set, naming the ones
missing, and with a key that is not an EC P-256 private key; it never prints
the key. A Key ID or Team ID that is not ten capital letters and digits is
refused too.

## Sandbox and production

Apple runs two sets of push servers. A development build of the app gets its
tokens from the sandbox servers; a build from the store or a test channel gets
them from production. The app says which when it registers, and the stack
sends each phone's push to the servers its tokens came from. Nothing in the
settings chooses one: the same key works on both.

## Without the settings

The API starts and logs `The push key is not configured; no phone is rung for
a call`. No phone is rung. `GET /api/server-info` does not list `call-push`
in `features`, so the app can tell its user that this stack does not ring
phones. Phones can still sign in and register; calls still ring the web app.

## How to tell it works

1. `GET /api/server-info` lists `call-push` in `features`.
2. Sign in on a phone with the app. The API logs `Device registered` with the
   device's id.
3. Call a number that rings that user. The API logs `Rang phones for a call
   offer` with `sent` at 1 or more, and the phone rings.

If the API logs `The push service refused the stack’s call pushes` at error
level, the push service turned the stack away, whichever phone it rang. The
line names the reasons:

| Reason | What to fix |
|---|---|
| `InvalidProviderToken`, `MissingProviderToken` | The key, the Key ID or the Team ID is wrong, or they do not belong together. |
| `BadEnvironmentKeyIdInToken` | The key is limited to the other environment. Use a key for both. |
| `UnrelatedKeyIdInToken`, `Forbidden` | The key is not one for this app's team, or it was revoked. |
| `ExpiredProviderToken` | The stack's clock is wrong. Set it right (NTP). |
| `BadTopic`, `TopicDisallowed` | The app identifier the app registers with is not one of this team's, or the app has no VoIP push capability. |

The line also names, under `topics`, the app identifiers (with `.voip`) the
refused pushes were for, so a `BadTopic` from one phone with the wrong app
identifier can be told from a stack whose own setting is wrong.

A push the service refused for one phone only (`Unregistered`, `BadDeviceToken`,
`DeviceTokenNotForTopic`) removes that phone's record; the app registers again
at its next launch. `TooManyRequests`, `ServiceUnavailable` and timeouts are
logged at warn and pass by themselves.

## Changing the key

Create a new key as above, set the three variables to it, restart the API,
then revoke the old key in the developer account. A revoked key that is
still configured makes every push fail with `Forbidden` or
`InvalidProviderToken`.

## Related

- [Environment variables](environment.md)
- [Devices](../develop/devices.md) — how a phone is rung, and the record behind it
- [Security](../develop/security.md#the-push-key) — what the key can do
