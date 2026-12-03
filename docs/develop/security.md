# Reporting a security issue

For anyone who has found a vulnerability. Covers where to send it, and how
the device push tokens the API keeps are handled.

**Do not open a public issue, discussion, or pull request for a security
problem.** Report it privately through GitHub's private vulnerability
reporting: the **Security** tab of the repository, then **Report a
vulnerability**.

The full policy — what to include, what response times to expect, the
disclosure window, and what is in scope — is in
[SECURITY.md](../../SECURITY.md) at the repository root.

## Device push tokens

The API keeps a push token for each phone the app is signed in on (see
[Devices](devices.md)). A token is enough to wake the phone it belongs to, so
it is handled like a credential: our code never logs one, a route never
returns one and an error never quotes one (the database client's query log,
on only in development, prints what it is given), and the record holding it
is deleted by the database with the session that registered it. A report
of a token leaking through a log, an answer or an error is a security issue.

## Related

- [Contributing](contributing.md)
- [Devices](devices.md)
- [Deploying](../operate/deploy.md) — the settings a deployment is expected to get right
