# Environment variables

Reference for whoever configures a stack. One row per variable: which services
read it and what it is for.

All services and the Prisma CLI read the root `.env`. `.env.example` documents
every variable with local defaults.

| Variable | Used by | Purpose |
|---|---|---|
| `DATABASE_URL` | api, db | PostgreSQL connection string |
| `REDIS_URL` | api, call-controller | Redis connection string |
| `NODE_ENV` | all | `development` or `production` (the default). Controls secure cookies, and whether `TWILIO_SIGNATURE_CHECK` may be off |
| `LOG_LEVEL` | api, call-controller | Pino log level |
| `API_PORT`, `API_HOST` | api | Listen address (default `3001`) |
| `CALL_CONTROLLER_PORT`, `CALL_CONTROLLER_HOST` | call-controller | Listen address (default `3002`) |
| `BETTER_AUTH_SECRET` | api, call-controller | Session signing secret. Also signs the socket JWT. Generate with `openssl rand -base64 32` |
| `BETTER_AUTH_URL` | api | Public URL of the API. Auth callbacks, Twilio messaging webhooks and media links are built on it |
| `INTERNAL_API_TOKEN` | api, call-controller | Shared secret the call controller presents on the API's `/internal` routes. Generate with `openssl rand -base64 32` |
| `CORS_ORIGIN` | api, call-controller | Allowed browser origin (the web app URL); a comma-separated list for more than one. Only a page on one of these origins (or on the API's own) may change anything with the session cookie: any other write that carries it is refused with 403. Give each entry as the browser sends its origin (`https://app.example.com`): it is matched exactly, with no wildcards. Its first entry is also where invite and reset links point |
| `TRUST_PROXY` | api | Whom to believe about `X-Forwarded-For` when deciding a client's address. `false` (the default), `true`, or the proxies' addresses or CIDR ranges. See [Deploying](deploy.md) |
| `SMTP_URL` | api | Optional. Where to send mail, as `smtp://user:pass@host:587` or `smtps://…`. Set it together with `EMAIL_FROM` |
| `EMAIL_FROM` | api | Optional. The `From` header, e.g. `Phone system <no-reply@example.com>`. Without these two the API sends no mail and the admin console shows every link to copy |
| `APNS_KEY` | api | Optional. The company's push key: the text of the `.p8` file, with real line breaks or `\n` in their place. Set it together with `APNS_KEY_ID` and `APNS_TEAM_ID`. See [Call push](call-push.md) |
| `APNS_KEY_ID` | api | Optional. The push key's 10-character Key ID |
| `APNS_TEAM_ID` | api | Optional. The 10-character Team ID of the developer account the key belongs to. Without these three no phone is rung for a call, and `/api/server-info` does not list `call-push` |
| `NEXT_PUBLIC_API_URL` | web | API URL the browser calls |
| `NEXT_PUBLIC_CALL_CONTROLLER_URL` | web | Call controller URL for Socket.IO and voice tokens |
| `WEBHOOK_BASE_URL` | api, call-controller | Public HTTPS base URL of the call controller that Twilio can reach |
| `INTERNAL_API_URL` | call-controller | Where the call controller reaches the API's internal routes (default `http://localhost:3001`) |
| `DEPARTMENT_CACHE_TTL_SECONDS` | api | Routing cache TTL in Redis (default 24 hours) |
| `STORAGE_ENDPOINT` | api | S3-compatible endpoint URL. Leave unset only for AWS S3 itself |
| `STORAGE_REGION`, `STORAGE_BUCKET` | api | Region value the provider expects (`auto` for R2) and the bucket name |
| `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` | api | Key pair with read, write and delete rights on the bucket |
| `STORAGE_FORCE_PATH_STYLE` | api | `true` or `false`. Defaults to `true` when `STORAGE_ENDPOINT` is set, `false` otherwise |
| `STORAGE_KEY_PREFIX` | api | Optional prefix in front of every object key |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | api, call-controller | Account credentials and webhook signature validation. Set both or neither |
| `TWILIO_API_KEY`, `TWILIO_API_SECRET` | call-controller | Voice token minting |
| `TWILIO_TWIML_APP_SID` | call-controller | TwiML app for outbound browser calls |
| `TWILIO_HOLD_AUDIO_URL` | call-controller | Optional hold music URL |
| `TWILIO_VOICE_FALLBACK_URL` | api | Optional `https` URL every number's voice fallback points at. Unset, it is the API's own `<api url>/webhooks/twilio/fallback/voice`. See [Twilio configuration](twilio.md#when-the-call-controller-is-down) |
| `TWILIO_SIGNATURE_CHECK` | api, call-controller | `on` (the default) or `off`. Off accepts unsigned Twilio webhooks, for posting them by hand on a development stack; unless `NODE_ENV=development`, the services refuse to start with it off. See [Twilio configuration](twilio.md#webhook-signatures) |

In production, session cookies are set with the `__Secure-` prefix and require
HTTPS.

## What a stack tells a client

A client that is not built for one stack, such as a phone app, learns the
stack from two public answers ([How a client finds a stack](../develop/server-info.md)).
No variable of their own feeds them:

- The web app's `/.well-known/iziphone` answers `apiUrl` with
  `NEXT_PUBLIC_API_URL`, the address the web app was built to call.
- The API's `/api/server-info` answers `callControllerUrl` with
  `WEBHOOK_BASE_URL`, or `null` when it is unset, and lists `call-push` in
  `features` when the three `APNS_*` variables are set.

A stack that serves phones must have `WEBHOOK_BASE_URL` set on the API, to the
call controller's public address. Unset, the answer is `null` and a phone app
has nowhere to open the socket or ask for a voice token. A phone app uses it
for what the web app uses `NEXT_PUBLIC_CALL_CONTROLLER_URL` for, so it has to
be an address a phone can reach, not only Twilio.

## Related

- [Object storage](object-storage.md) — which `STORAGE_*` values each provider wants
- [Twilio configuration](twilio.md) — where the `TWILIO_*` values come from
- [Email](email.md) — the optional SMTP pair
- [Call push](call-push.md) — the optional push key that rings phones
- [Deploying](deploy.md) — `TRUST_PROXY` and the reverse proxy
