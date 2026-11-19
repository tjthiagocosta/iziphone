# 0019. Missed incoming texts are read back from Twilio

Date: 2026-11-19 · Status: Accepted.

## Context

An incoming text reaches iziphone in one way: Twilio posts it to the API's
messaging webhook, `POST /webhooks/twilio/messages/inbound`. When the API
cannot answer, during a restart, a deploy, a crash or while its address is
unreachable, Twilio tries once, logs error 11200 and never sends that text
again (issue #6). The text stays in the account's message log at Twilio and
never reaches a thread, so nobody answers it.

A STOP or a START sent in that time is lost the same way. Carriers and Twilio
still act on it, but iziphone's suppression list does not, so the composer
offers a contact who opted out, or refuses one who opted back in.

The webhook is the right path for a text: it arrives in a second and reaches
the people on the line at once. What is missing is a way to find out,
afterwards, which texts it never brought.

## Decision

- **The API reads back what the webhook missed.** A job in the API asks
  Twilio for each line's incoming texts and stores the ones iziphone does not
  have. It runs ten seconds after the API is ready, because the usual miss is
  a restart and its texts should appear right away, and then every five
  minutes. The webhook stays the real-time path; the job is the safety net.
- **One instance runs it at a time.** A run takes a Redis lock
  (`messaging:inbound:catch-up`, four minutes) with a holder token, releases
  it only while it is still the holder, and stops starting new work thirty
  seconds before it expires. A run that cannot take the lock reads and writes
  nothing.
- **It reads the lines the webhook files texts for**: numbers that are not
  deleted, are active, and can text. Lines never read go first, then the one
  read longest ago, so a run cut short by its deadline leaves the others for
  the next run rather than starving them.
- **Each line has a checkpoint in the database.** `inbound_message_checkpoints`
  holds, per line, the time before which every incoming text Twilio holds is
  stored, set aside, or known. A run reads the line from ten minutes before
  its checkpoint, which absorbs the clock difference with Twilio and the time
  Twilio takes to list a text, to one minute ago, which leaves the texts that
  are arriving now to the webhook. The window never starts before the line
  joined this deployment, whose earlier texts belong to whatever held the
  number before, and never more than seven days back.
- **The checkpoint moves only when the whole window is done.** Every text in
  it must be stored, found already stored, or set aside as the webhook would
  set it aside (an unknown line, a line nobody holds). A text that fails to
  store or cannot be read keeps the checkpoint where it was; the others in
  the window are stored anyway, and the next run tries the window again.
- **A text is stored through the webhook's own path**, with the same
  duplicate key, so it is stored once whichever path reaches it first, and
  it is filed, quarantined, announced to the browsers and given its media
  exactly as the webhook would. Before storing, the job looks the window's
  texts up by that key and counts the ones it finds as already stored, so a
  text re-read by the overlap costs a lookup, not a failed insert.
- **A caught-up text keeps its own time.** It is stored at the moment Twilio
  received it, so it sorts where it belongs in its thread, and it moves the
  thread's last activity forward only when it is newer than what the thread
  already shows. It counts as unread.
- **A caught-up STOP or START is applied only when it is the newest word from
  that contact on that line**: later than the pair's last suppression or
  release, and later than the newest STOP or START text already stored from
  that contact on that line. The second test matters because a START with
  nothing to release changes no row, so its text is the only trace it
  leaves. An older keyword is stored as a message and changes nothing. When
  it does apply, the suppression takes the text's own time, and the write is
  conditional on the row as it was read: a change in between fails the text,
  and the next run reads it again. A keyword from the webhook arrives now and
  is always the newest, so the webhook's behaviour is unchanged.
- **A text a messaging service delivered elsewhere is still stored.** A
  service with its own inbound address sends a line's texts there instead of
  to the API, and readiness already warns about it. The line is still one
  iziphone manages and the text is still to it, so the job stores it in the
  line's thread like any other. The service's setting is not changed.
- **Only what iziphone read is kept.** The stored payload is built from the
  fields the job parses (ids, numbers, body, direction, status, dates, the
  service, the media ids and types), never from the SDK's object, which leads
  to the account's credentials. Media is addressed as the webhook addresses
  it and downloaded by the same code.
- **The logs say what happened without what was said.** Each text the job
  stores is a warning with its message id and line id, because it means the
  webhook missed it; each run ends with one summary of lines and texts. No
  log carries a body or a full phone number, and a Twilio error is reduced to
  its status, code and message before it is logged, because the SDK's error
  carries the request, credentials included.
- **A deployment without Twilio credentials does not run it.** It has no
  texts to read back, and the job says so once at boot instead of failing
  every five minutes.

## Consequences

- A text missed during a restart appears within about six minutes, at most
  one minute of settling plus one interval, sorted at the time it was sent.
  A browser with the thread open shows it on its next refresh when it falls
  inside the newest page; one older than that page appears when the thread
  is opened again.
- Twilio sees about one request per line that can text every five minutes,
  to list its recent texts (one more per thousand texts in the window), plus
  one per caught-up MMS to list its media. These are reads of what the
  account already holds.
- A text Twilio lists that cannot be read, because it does not parse or its
  media cannot be listed, holds its line's checkpoint. Every run lists the
  window again, logs the text as an error and counts it as failed, until the
  seven-day bound moves past it and the run warns that older texts are not
  read. The other texts on the line are stored meanwhile. Media is asked for
  only for a text that is not stored yet, so a text already stored never
  holds the checkpoint and costs no media request on a later run.
- An outage longer than seven days loses the texts older than that.
- A caught-up text is filed with whoever holds the line when the run stores
  it, as any incoming text is filed with whoever held the line as its
  transaction read it
  ([0011](0011-a-lines-history-stays-with-the-owner-it-was-written-under.md)).
- The job reads the texts, not Twilio's own opt-out list; a STOP that never
  reached the account's message log is not seen.
- The window is asked of Twilio by the date a text was sent and filtered
  here by the time Twilio received it. This relies on Twilio dating an
  incoming text as sent when it received it; one listed with no sent date
  would not be found.
- A Redis flush loses only the lock. The checkpoints live beside the data
  they describe.

## Alternatives considered

- **An SMS fallback URL on each number.** Twilio would call a second address
  when the first fails, but the only other service is the call controller,
  which has no database and cannot store a text
  ([0001](0001-two-services-one-database.md)), and a second route on
  the API is down with the API.
- **Twilio's webhook retry settings.** They retry within seconds of a failed
  connection, not across a restart or a deploy that takes a minute or more.
- **Reading a fixed window every run, with no checkpoint.** It reads every
  text on every line every five minutes, and an outage longer than the window
  still loses texts.
- **Starting from the newest text already stored.** A text the webhook stored
  after the outage is newer than the ones the outage dropped, so a window
  starting there would never see them.
- **The checkpoint in Redis.** A flush would lose it, and every line would go
  back to the seven-day bound; whatever was missed before that would be lost
  without a word. A checkpoint is a fact about the stored texts, so it lives
  in the database with them.
