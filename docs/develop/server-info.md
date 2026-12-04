# How a client finds a stack

For developers of a client, such as a phone app, that is not built for one
stack. Explains the two public answers a stack gives a client it has never
met, the rules for the version number and the feature names in them, and how
a client is meant to use them. The reasons are in
[decision 0048](../decisions/0048-a-stack-describes-itself.md).

The web app is built for one stack: it learns where the API and the call
controller are from build-time variables and is deployed with them. A phone
app is not. One app talks to whichever stack its user signs in to, and that
stack may be older or newer than the app. So a stack answers two questions:
where are its parts, and which version of the API does it speak.

## The web app points at the API

A person knows the address they open in the browser, which is the web app's.
The web app answers, to anybody, with no session and no redirect to the
sign-in page:

```http
GET /.well-known/iziphone

200 OK
Content-Type: application/json

{ "apiUrl": "https://api.example.com" }
```

`apiUrl` is the address the web app itself calls the API on
(`NEXT_PUBLIC_API_URL` when it was built). The body holds nothing else. It is
passed on as written, and with the variable unset it is the development
default, `http://localhost:3001`, so a stack that serves phones must build
the web app with the API's public address, without a trailing slash. The
shape is `ApiLocationSchema` in `@repo/dto`. The route is
`apps/web/src/app/.well-known/iziphone/route.ts`, an app router route
handler; the session guard lets every path under `/.well-known/` through.

## The API describes the stack

The API answers, to anybody, with no session, under the ordinary rate limit
(100 requests a minute per address):

```http
GET /api/server-info

200 OK
Content-Type: application/json

{
  "product": "iziphone",
  "apiVersion": 1,
  "features": [],
  "callControllerUrl": "https://calls.example.com"
}
```

- `product` is always `iziphone`, so a client can tell it reached a stack and
  not some other server.
- `apiVersion` is the version of the API the stack speaks. It is **1**.
- `features` names what was added since version 1: `call-push` on a stack
  that can ring phones, nothing otherwise (see [the names](#the-features-rule)).
- `callControllerUrl` is the call controller's public address
  (`WEBHOOK_BASE_URL`), or `null` when the stack was not given one. Only its
  scheme, host, port and path prefix are published, with no trailing slash:
  any credentials, query or fragment in the setting are left out.

It says nothing else: no software version, no build, no host but the call
controller's, nothing about the Twilio account. The shape is
`ServerInfoSchema` in `@repo/dto`, and the route checks what it sends against
it. The route and the number live in `apps/api/src/server-info/`.

## The version rule

`apiVersion` is one whole number. It goes up by one only with a change that a
client already in people's hands could not survive:

- a route or a field removed;
- a route or a field kept but given another meaning;
- a new step a client must take that an older client does not know about.

Everything additive leaves it alone: a new route, a new optional field, a new
value a client can ignore. The number and this rule are in
`apps/api/src/server-info/server-info.ts`.

## The features rule

`features` lists names for things added since version 1 that a client may
want to look for before using them, such as a route an older stack does not
have. A name is added with the thing it names, never ahead of it. Taking a
published name away is a removal, which only a new version may make. A client
ignores every name it does not know.

The names today:

| Name | Listed when | Means |
|---|---|---|
| `call-push` | The stack holds a push key (the three `APNS_*` settings, see [Call push](../operate/call-push.md)) | A phone signed in here is rung for a call by a push, even with the app closed ([Devices](devices.md#how-a-phone-is-rung)). Without it the app can sign in and register, but nothing wakes it for a call. |

`call-push` is the one name that depends on how the stack is configured,
not only on its version: a stack can drop it by losing its key, and a client
reads it each time rather than once.

## How a client uses them

This is the order a client follows. Nothing in this repository is a client of
it yet; the web app is built for its own stack and does not read either
answer.

1. Take the address the person typed, which is the web app's, and read
   `<that address>/.well-known/iziphone`. Take `apiUrl` from it.
2. Read `<apiUrl>/api/server-info`. Check that `product` is `iziphone`.
3. If `apiVersion` is higher than the highest version the client knows,
   **stop**, and tell the person to update the app: the stack has changed in
   a way this client cannot follow. If it is one the client knows, go on.
   Read `apiVersion` by itself first and only then parse the rest: a later
   version may change or remove another field, and a client that parses the
   whole answer first fails there before it can say "update the app".
4. Before using something listed as a feature, look for its name in
   `features`. Ignore names the client does not know.
5. Use `callControllerUrl` for the socket and the voice routes. When it is
   `null`, the stack cannot place or take calls for this client; say so
   rather than guess an address.

A client parses both answers leniently: a field it does not know is dropped,
not refused, because a newer stack on the same version may add one.

## Related

- [Environment variables](../operate/environment.md) — which settings feed the two answers
- [Architecture](architecture.md)
- [Decision 0048](../decisions/0048-a-stack-describes-itself.md)
