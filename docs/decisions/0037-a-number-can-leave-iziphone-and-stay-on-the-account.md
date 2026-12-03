# 0037. A number can leave iziphone and stay on the Twilio account

Date: 2026-12-03 · Status: Accepted

Changes the point "Removing an added number leaves its webhooks" of
[0017](0017-adding-a-number-the-account-holds-takes-it-over.md): there is now
a way to take a number off this deployment that clears them.

## Context

Until now the only way to take a number out of iziphone was Release, which
gives it back to Twilio for good
([0016](0016-a-number-is-released-only-from-the-reserve.md)). That is the
wrong tool in three ordinary cases:

- the number moves to another system the business runs on the same Twilio
  account;
- the deployment is shut down and the business keeps its numbers;
- the number was added to the wrong deployment.

In each, the business wants to keep the number and its bill, and only wants
this deployment to stop answering it. Moving it to the reserve does not do
that: Twilio still sends its calls and texts here, and the number stays in
the list. Doing it by hand in the Twilio Console leaves the list showing a
number that no longer reaches anybody.

## Decision

**Remove from iziphone** is a second action next to Release, with its own
route (`POST /api/admin/phone-numbers/:id/remove`) and its own confirmation.

- **Only from the reserve**, as Release is, and not for a number whose
  release has not finished; a number whose removal has not finished cannot be
  released either. Taking a line away from its people stays its own step.
- **At Twilio it clears every webhook iziphone sets** on the number: the
  voice URL, the voice fallback URL, the status callback and the messaging
  URL. It checks Twilio's answer and fails if any of them is still set. It
  leaves everything else alone: the number stays on the account and keeps
  being billed there, and it stays a sender of its messaging service, which
  carries its texting registration. It does not put back what the number
  carried before iziphone configured it. Clearing the messaging URL stops
  texts only when the service defers to the number's own webhook: a service
  that sends its senders' texts to its own inbound URL, pointed here, keeps
  delivering them, and iziphone drops them, until the number is taken out of
  that service in Twilio. The confirmation says so rather than changing the
  service, which may carry other numbers.
- **Here the row is kept, with a status of its own, `REMOVED`**, distinct
  from `RELEASED`, so the history says which happened. The routing cache is
  refreshed, and the audit log gets `phone_number.removed`, with the webhooks
  the number had, so an operator can put them back by hand. They are read
  from Twilio as the removal clears them, so they are kept only when the
  removal finishes in one pass: a removal resumed after Twilio had already
  cleared them records them as already empty.
- **It follows the shape of a release.** The number is first marked
  `REMOVED` on the condition that it is still in the reserve, so nobody gives
  it to someone while Twilio is changed. If Twilio refuses, it goes back to
  the reserve and `phone_number.removal_failed` records why. The row leaves
  the list only once Twilio's answer is in. A removal that stopped half-way is
  listed as **Removal unfinished**, and **Finish removal** asks Twilio again:
  clearing webhooks twice changes nothing, so asking again is always safe and
  one status is enough. A number the Twilio account no longer has is removed
  here all the same, and the answer says nothing was changed at Twilio.
- **Everything that treats a released number as gone treats a removed one
  the same way**: the list, assigning, messaging, Reconnect, the readiness
  check and every conditional write.
- **It comes back through Add a number you own**, which lists it as
  **Removed here before** and revives its row, as it does for a number
  released here, so its calls and conversations stay with the owners they
  were written under.

## Consequences

- An administrator can hand a number to another system, or wind a deployment
  down, without losing the number or touching the Twilio Console.
- A removed number answers nothing until somebody points it elsewhere, except
  for the texts of a messaging service that sends them here itself, which
  keep arriving and are dropped until the number leaves that service. Twilio
  goes on billing it, and the confirmation says both plainly. Release's
  confirmation now says plainly that a released number leaves the account.
- Adding a number the account holds still records what it carried, and
  removing it does not restore that; the audit log and the Twilio Console are
  how it is put back.
- A schema change: one value in the `PhoneNumberStatus` enum.

## Alternatives considered

- **Restore the webhooks the number had before it was added.** The import's
  audit entry holds them, but a number bought here had none, those settings
  may point at a system that no longer exists, and a restore that half
  works is worse than a clear "nothing answers it now". Rejected; the audit
  log keeps them for an operator who wants them back.
- **A flag on Release.** One route fewer, and one confirmation that has to
  explain two opposite outcomes for the bill. Rejected: the two actions mean
  different things to the business, so each has its own route, wording and
  audit entry.
- **Delete the row.** Would let the number be added again with nothing to
  revive, and would orphan or delete its calls and conversations. Rejected
  for the same reason as for a released number.
- **Two statuses, "being removed" and "removed".** More honest about the
  moment in between, at the cost of a second enum value and a second set of
  rules. Not needed: the row's `deletedAt` already tells the two apart, as
  it does for a release, and asking again finishes the job.
