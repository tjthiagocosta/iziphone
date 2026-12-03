# 0049. A device belongs to the session that registered it

Date: 2026-12-03 · Status: Accepted

## Context

A phone app is coming. To wake a phone for a call, or tell it about a text,
the stack will send a push to an address the platform gives each installed
copy of the app: a push token. The API has to keep those addresses, and keep
them true. A user can be signed in on several phones at once, a token can
change (a restore, a reinstall), and a phone can change hands.

The costly mistake is waking a phone that can no longer answer: one whose
user signed out, whose session an admin or the user revoked, whose password
was reset, or whose user was deleted. Each of those already ends the session
row, through Better Auth or through our own code (the sessions routes, the
access link, deleting a user), and there will be more ways later.

## Decision

1. A device belongs to the session that registered it. The `devices` row has
   a foreign key on its session with a cascading delete, and a session has
   one device at most. Whatever removes a session row removes its device, in
   the database, with no code of ours.
2. The app registers its device with `PUT /api/user/devices/current` at every
   launch and can remove it with `DELETE /api/user/devices/current`. Both act
   on the session making the request; there is no device id in the path.
3. A push token identifies one installed copy, so it is held by one device at
   a time. A session that registers a token another session's device holds
   takes it: that device is removed in the same transaction.
4. Our code never logs a token, a route never returns one and an error never
   quotes one; the database client's query log, on only in development,
   prints what it is given. The record keeps nothing about the phone beyond
   what a push needs: no name, no model, no location, no advertising or
   vendor identifier.

## Consequences

- Every way a session ends, present and future, stops the phone being woken
  at the same moment. Nobody has to remember to clean up devices when adding
  a new one.
- A phone that signs in again is a new session and registers again; it gets
  a new device row, and its old one went with its old session.
- A session that expired but has not been removed yet still has its device.
  Whatever sends pushes reads only devices whose session has not expired;
  removing such rows ahead of that is a follow-up, not a correctness need.
- The `Session` model, which Better Auth owns, gains a relation. Better Auth
  reads and writes sessions by their own fields, updates a session in place
  when it extends it and deletes the row when it ends one, so the relation
  changes nothing it does.
- A user's devices are found through their sessions or the `userId` the row
  also carries. The API sets that `userId` from the session, never from the
  request, so it is always the session's user.

## Alternatives considered

- **A device belonging to the user, removed by code on each way a session
  can end.** It would survive a sign-in on the same phone. Rejected: every
  place that ends a session (sign-out, revocation, the access link, deleting
  a user, Better Auth's own cleanup, and any added later) would have to
  remember the devices, and one forgotten path keeps waking a phone nobody is
  signed in on.
- **A device list the user manages by hand.** The user would see and remove
  their phones. Rejected for now: it asks the user to do what the session's
  end already says, and a phone the user forgot to remove would still be
  woken. A list can be added later over the same rows.
