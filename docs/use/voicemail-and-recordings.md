# Voicemail and recordings

For agents and supervisors. Covers where audio from a call appears, who can play
it, and what the messages mean when it is gone.

## Where they are

A call appears as a card in the conversation with the other party, saying what
kind of call it was, how long it lasted, and who handled it: "Answered by
Alex", "Placed by Alex", or, for a call that was transferred, "Answered by
Alex, transferred to Jordan, then to Sam". Somebody added to the call reads
as joining it, a teammate by name and an outside number by the number, in
the order everybody joined: "Answered by Alex, joined by (555) 010-0142". A
call an agent sent to a teammate's voicemail ends with it: "Answered by Alex,
sent to Jordan's voicemail", or "Answered by Alex, transferred to Jordan,
sent to Sam's voicemail"; the teammate was never on the line, so they are
named for the message, not as somebody who handled the call. A
number that was rung and never answered is not named, nor is a teammate who
did not pick up. Under the title, the card shows which way the call went: the
caller's number, then your line, for a call that came in, and your line, then
the number dialed, for a call an agent placed. A call no agent was on, such as
an incoming call nobody answered, names nobody. Any audio kept for it — a voicemail
the caller left, or the recording of the conversation — shows as a player on
that card. The inbox also has a **Voicemails** tab that lists just the
voicemails.

Nothing downloads until you press play.

When a transcript exists for the call, it appears under a **Transcript** heading
on the same card.

## Who can play what

A voicemail is a message left on a line, so anyone who can see the call can play
it. Everyone who handled a call can see it, a teammate it was transferred to
included, and so can a teammate whose voicemail it was sent to. Having been
on a call does not let an agent hear its recording: that follows the rule
below, as for any other call.

The recording of a conversation is for the roles holding `recordings:listen`,
which is supervisors and admins. An agent's call history does not mention it at
all. Deleting a recording by hand is an admin action.

## When there is no audio

- "This voicemail was deleted by the retention policy" — it outlived the deployment's retention period. The call still records that there was one.
- "This voicemail was deleted" / "This call recording was deleted" — an admin deleted it. The audio is gone for everyone and cannot be recovered.
- "No audio was kept for this voicemail" — the call knows about a voicemail but no audio was stored.
- "This recording is no longer available" or "This recording could not be loaded" — the audio could not be fetched. The player offers **Try again**.

## Related

- [Recording retention](../admin/recording-retention.md) — how long audio is kept, and who sets that
- [Permissions and roles](../admin/permissions-and-roles.md)
