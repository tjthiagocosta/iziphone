# 0023. A text that did not arrive says so

Date: 2026-12-01 · Status: Accepted

## Context

A text an agent sends goes through three hands: the API stores it and gives it
to Twilio, Twilio hands it to a carrier, and the carrier may or may not report
back whether it reached the phone. Twilio reports each step to the API with a
status callback (issue #2). In Twilio's terms a text is `queued`, `accepted` or
`sending` while Twilio has it; `sent` once Twilio has handed it to the carrier;
`delivered` when the carrier confirms it reached the phone; `undelivered` when
the carrier reports it could not deliver it; and `failed` when Twilio could not
send it at all.

Before this, the thread showed a failure only for a text stored as failed, and
nothing at all for the rest. An agent could not tell a delivered text from one
still on its way, or from one that would never arrive. The inbox gave no sign
either. Several gaps made the stored status itself unreliable:

- Twilio's `sent`, `queued`, `accepted` and `sending` were read as one status,
  so the API could not tell a text the carrier had taken from one Twilio still
  held, and a `sent` callback after a `queued` one was dropped as a repeat.
- Twilio's `failed` and `undelivered` were read as one failure, although one
  means the text never left and the other that it left and did not arrive.
- A callback that arrived before the send had stored Twilio's message id was
  kept as an orphan and never applied, so the text stayed where it was even
  when Twilio had since reported it delivered or failed.
- Two callbacks for one text, handled at once, each read the stored status,
  each decided it could replace it, and the slower write won, even when it was
  the older report.
- A callback that never came, because the API was down or the carrier never
  reports, left the text where it was for ever.

## Decision

- **Six readings, in Twilio's own terms.** A text of ours reads, under its
  body:
  - **Sending…** while Twilio has not handed it to the carrier: it is pending
    here, or Twilio has it queued or on its way.
  - **Sent** once Twilio reports the carrier took it. It stays "Sent" however
    long the carrier takes to confirm delivery, because some carriers never
    do; after ten minutes its hover text says so.
  - **Delivered** once the carrier confirms it reached the phone. Nothing
    reports a text read, so nothing says so.
  - **Message failed** when the text was never sent: Twilio refused it when
    we sent it, Twilio took it and could not send it (Twilio's `failed`), or
    the API refused it before it reached Twilio, because the contact had opted
    out or Twilio did not answer.
  - **Undelivered** when the text was sent and the carrier reported it did not
    deliver it (Twilio's `undelivered`).
  - **Status unknown** when a text still reads "Sending…" ten minutes after it
    was written: nobody has confirmed it was sent.
  The wording is the provider's own distinction between a text that never left
  (`failed`) and one that left and did not arrive (`undelivered`), so the
  agent knows which happened.
- **Storage keeps that split.** Twilio's `failed` (and `canceled`) is stored
  `REJECTED`, like a send Twilio refused outright; `undelivered` is stored
  `FAILED`. Both keep the error code, the reason and `failedAt`. A failure
  still gives way to a delivery reported after it. The API's own refusals
  before Twilio (`recipient_suppressed`, `provider_transport_error`) stay
  stored `FAILED`, and the web reads those two codes as "Message failed".
- **`sentAt` means the carrier took it.** It is set by a report that says so:
  Twilio's `sent`, or a delivery when no `sent` came first. Twilio taking the
  send request no longer sets it. A `sent` report applies only to a text that
  is still on its way and has no `sentAt`; it leaves the status `ACCEPTED`,
  counts as a change, and so tells an open thread to read the text again.
- **A failure names its type, then what to do.** A pure map in the web app
  turns the stored error code into a type and a sentence: Invalid recipient,
  Invalid number configuration, Spam content, Server failure, or Rejected for
  a code the map does not know or one the carrier gave no reason for. A
  Rejected code shows the reason stored with it, as Twilio gave it, or its
  number when nothing was stored. The API keeps storing what Twilio says; the
  wording lives with the page that shows it. For a text Twilio did not answer
  for, the sentence says it may or may not have gone out and does not tell the
  agent to send it again.
- **Ten minutes is one constant on each side.** The web app reads a text still
  sending as unknown once its age reaches `STATUS_UNKNOWN_AFTER_MS`, and a
  thread left open turns it at that moment without a reload. The API has a
  constant of the same name and value that decides which texts the sweep asks
  about. The two are kept apart on purpose: the web app and the API are built
  and deployed separately, the web app takes no runtime value from the API,
  and the number appears in both places so that each can be read on its own.
  A change to one must change the other.
- **A callback that came first is replayed after the id is stored.** The send
  commits Twilio's message id and `ACCEPTED` first, as it always did. Then, in
  a transaction of its own, it applies every orphaned callback for that id in
  the order they arrived, each through the guarded write, and files each as
  processed. A callback that carries no time of its own is dated by when it
  arrived. A replay that fails is logged as a warning and the send still
  succeeds.
- **Every status write is guarded.** One rule says which stored statuses a
  report may replace, and the write names them: an update where the status is
  still one of those (and, for `sent`, where `sentAt` is still empty). A write
  that changes no row was overtaken by another report and notifies nobody.
  Callbacks, the replay and the sweep all write this way.
- **A sweep asks Twilio about texts with no final status.** Every five
  minutes, and thirty seconds after boot, one API instance holding a Redis lock
  (`messaging:outbound:status-sweep`, four minutes) asks Twilio about at most
  50 outgoing texts that have been pending or accepted for ten minutes or more
  and are under seven days old, through the same Twilio client the API sends
  with, sent or not: a delivery report can be lost too. The answer is read as
  a callback is read, goes through the guarded write and, when it changes the
  text, sends the same notice a callback sends. A text Twilio has nothing new
  about is marked as asked, and the sweep takes the least recently asked
  first, so a carrier that never reports cannot keep the newer texts from
  being asked about. A text still pending with no Twilio id is left alone and
  never marked failed: the API cannot tell whether it reached Twilio, and the
  sweep has nothing to ask about. The logs carry counts and message ids, never
  a body or a number. A deployment without Twilio credentials does not run it.
- **There is no retry button.** An agent who wants to send a failed text again
  sends it from the composer, where it goes out as a new message.

## Consequences

- A text reads where it is, and the inbox row of a conversation whose last
  text failed starts with "Message failed:" or "Undelivered:". The
  conversation list carries the last message's failure code for that.
- A text to a carrier that never confirms delivery reads "Sent", which is what
  Twilio told us. "Status unknown" is kept for a text nobody has confirmed was
  sent.
- A text whose callback was lost gets its real status within about fifteen
  minutes: ten minutes of age, plus at most one interval of the sweep. The
  sweep keeps asking about a text it has no final status for, once each time
  it comes round to it, until the text is seven days old.
- A run asks Twilio at most 50 questions, so a backlog after a long outage is
  worked off over several runs.
- A text refused here before it reached Twilio, because the contact had opted
  out or Twilio did not answer, reads "Message failed", as the same opt-out
  refused by Twilio does. A text that Twilio answered with a temporary error
  (too many requests, or a server error) is stored `FAILED` with Twilio's own
  code and reads "Undelivered", although it was not sent: its code does not
  tell it apart from a carrier's.
- If the replay fails after the id is stored, the orphans stay orphans and the
  text keeps the status the send gave it until the sweep reads it, ten minutes
  on. A callback that is stored as an orphan after the replay has looked for
  orphans is found the same way.
- The web app and the API each hold the ten-minute threshold. If they drift,
  a text reads unknown before or after the sweep starts asking about it; no
  status is lost either way.

## Alternatives considered

- **Storing "unknown" as a status.** The API would have to write every text
  that reaches ten minutes, and a late callback would have to undo it. A
  reading the page derives costs nothing and is never wrong about the stored
  status.
- **Reading a text sent but never confirmed delivered as unknown.** Twilio did
  tell us the carrier took it, and some carriers never confirm; every text to
  such a carrier would look broken. The hover text says delivery is not
  confirmed instead.
- **One failure reading for `failed` and `undelivered`.** It hides whether the
  text left, which is what decides whether the contact may have it.
- **Wording the reason in the API.** It would put words for one page into the
  stored row, and changing them would mean rewriting stored rows. The code is
  the fact; the sentence is presentation.
- **Replaying only the newest orphan.** Newest by the provider's time is not
  reliable: a callback may carry no time of its own, and a `sent` that arrives
  after a `delivered` would win and leave the text sent. Applying all of them
  through the guarded write lets the transition rule decide.
- **Replaying in the transaction that stores the id.** A replay that fails, or
  runs past the transaction's time limit, would take the id with it, leaving a
  text Twilio has stored as pending with nothing to ask Twilio about, and one
  an agent might send again. With guarded writes the replay does not need to
  be atomic with the id.
- **Waiting for callbacks and never asking.** A lost callback would leave the
  text where it was for ever, which is the gap this closes.
- **Asking about every text in progress on each run.** It costs one request
  per text every five minutes for texts that will mostly report on their own
  within seconds, and an outage backlog would arrive at Twilio in one burst.
- **Marking a pending text with no Twilio id as failed.** The API cannot tell
  a text Twilio never got from one whose answer was lost on the way back, so
  calling it failed could be false, and an agent might send it twice.
- **A retry button.** It would invite a second copy of a text that may yet be
  delivered, and the composer already sends a text again as a new message.
- **One shared constant for the threshold.** It would need a package both the
  web app and the API import for one number, or a runtime value the web app
  fetches before it can draw a thread. Two named constants, each pointing at
  the other, are simpler.
