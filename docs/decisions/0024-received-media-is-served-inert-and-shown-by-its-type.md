# 0024. Received media is served inert and shown by its type

Date: 2026-12-01 · Status: Accepted

## Context

A picture texted to a line is downloaded from Twilio into the deployment's
bucket and served by the API at `/media/messaging/messages/<id>`, a public
URL whose random id is its only access control. The thread did not show it:
it listed each attachment as a line of grey text, the stored file name or
else the type. For a received file the stored name was the last segment of
Twilio's media URL, which is Twilio's id for the file, so the agent saw a
caption and a string of letters and digits where the picture should be.

Showing the picture means the web app points the agent's browser at that
URL, so how the API serves it matters first. The route answers on the API's
own origin, the one the agent's session cookie belongs to. The type it sent
was the type stored with the file, and for a received file that is whatever
the sender's phone declared. A file that is not a picture, opened from that
origin with a type a browser runs, would run with the agent's session.

The same routes serve an agent's own upload to Twilio while an outgoing text
is being sent (`/media/messaging/prepared/<id>`). Twilio reads the file's type
off that answer, and an upload may be a JPEG, PNG, GIF or PDF.

## Decision

**The API never lets the stored type decide how a file is shown.** One pure
rule (`apps/api/src/messaging/media-headers.ts`) turns the stored type into
the type and disposition the routes send:

- JPEG, PNG, GIF and WebP are served as themselves, inline. A browser draws
  them and runs nothing from them.
- A PDF keeps its type and is served as a download. It is an upload type
  Twilio has to receive as a PDF, so it keeps `application/pdf`; it is not
  shown in place, because a PDF viewer is a program of its own and the
  sandbox below stops it in some browsers.
- Anything else, SVG and HTML among it, is a download of type
  `application/octet-stream`.

Every answer from these routes, a 404 or an error included, carries
`X-Content-Type-Options: nosniff` and
`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`,
so even a file opened by its URL is a document that may do nothing. Nothing
that would stop another origin's `<img>` is added: the web app draws the
pictures straight from the API, and its own policy allows the API's origin in
`img-src`.

A message's file is sent with `Cache-Control: private, max-age=3600`. The
bytes behind an id never change, so a thread that shows the same picture on
every visit need not download it every time; `private` keeps the copy in the
agent's browser and out of any shared cache on the way. A prepared upload
carries no cache directive: its slot can take another upload until the text
is sent, and Twilio is its only intended reader.

**Received files have no name.** Twilio sends none for an incoming file, so
ingestion stores a null name rather than Twilio's id. Rows stored before keep
theirs; the web app treats a name that is only such an id (two letters and 32
hex digits, no extension) as no name.

**The thread shows an attachment by its type** (`attachmentDisplay` in
`apps/web/src/lib/messaging`). A JPEG, PNG, GIF or WebP is drawn inside the
bubble, in a box of fixed height so the thread does not move when it loads,
with a text alternative naming its type and size, and opens full size in a
new tab. Anything else is a label, "Attachment · PDF · 240 KB". An SVG is
never drawn, whatever its type says, and a picture that cannot be fetched
falls back to its label.

## Consequences

- An agent sees what a contact sent, without an id where its name would be.
- A received PDF, contact card or video is a label with nothing to open yet.
  Opening those can come later over the same inert downloads.
- A picture in a type outside the four (HEIC, say) is a label, since the API
  will not serve it as a picture.
- The fixed box leaves blank space beside a narrow picture and above a short
  one. The full picture is a click away.
- The browser tests' fake API sends the same headers for a picture as the
  route does; if the rule changes, the fake changes with it.

## Alternatives considered

- **Serve media from a separate origin.** A cookieless domain would make the
  type matter much less, but it is a second hostname every deployment has to
  run and certify. The headers give the same protection on the origin we
  have.
- **Sniff the bytes and serve the detected type.** Needs a library or a
  hand-written detector, and still ends in an allowlist. The declared type,
  checked against a short allowlist and backed by `nosniff`, is enough.
- **`no-store` for message media.** Every visit to a thread would download
  every picture in it again, for files that never change.
- **Show PDFs in place.** The sandbox that keeps every answer inert also
  keeps some browsers' PDF viewers from running, and the web app has no
  viewer of its own.
- **Load pictures through the web server's image optimizer.** The web server
  would fetch every received picture from the API on the agent's behalf; the
  pictures are small enough to draw as they are.
