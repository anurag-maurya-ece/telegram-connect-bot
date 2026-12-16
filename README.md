# HushPair

<img src="assets/logo.png" alt="HushPair logo" width="112">

HushPair is an 18+ Telegram bot with text-only anonymous chat and opt-in dating. It is a software development and educational demonstration of consent-based matching, anonymous message relay, reporting, and moderation. The two matching flows share safety controls, and a user can participate in only one live chat at a time.

- In private chat, use `/start` to accept the age and conduct rules.
- Use `/find` for anonymous chat, `/next` to try another partner, and `/stop` to leave. Searches expire after 30 minutes.
- Use `/profile nickname | short bio`, `/browse`, and `/matches` for dating. Both users must like each other before either can send a chat invitation. The recipient must accept the invitation. Use `/dating_off` to hide the profile.
- Use `/block` or `/report` to stop contact with the current or most recent partner. Use `/delete_me` to remove a profile. Moderator accounts listed in `MODERATOR_IDS` can review report IDs with `/reports` and suspend an account with `/suspend <report ID>`.

Age is self-attested. The bot relays message text without forwarding identity metadata and rejects common contact details and links. It does not store real-person chat messages. It stores Telegram IDs for matching and safety. Report records, suspensions, and blocks made by other users can survive profile deletion.

## Run and deploy

Use a separate BotFather token. Create a private PostgreSQL schema named `tg_connect` and give the application role `USAGE` and `CREATE` there. The bot creates its tables on startup. The PostgreSQL connection should use SSL and a direct or session-pooled endpoint.

Copy `.env.example` to `.env`, fill the values, install with `python -m pip install -r requirements.txt`, and run `python app.py`. Local mode uses Telegram polling when no public URL is configured.

On Render, deploy using `render.yaml` and fill the three prompted environment variables. Render provides the public URL and generates a webhook secret. Verify `/health` returns `ok` and send `/start` in Telegram. Run only one instance per bot token. The free web service can sleep when idle, so the first response after inactivity may be delayed.

## Cloudflare Workers deployment

The serverless webhook is in `worker/`. It uses the same `tg_connect`
PostgreSQL schema and application role as the Python service.

1. Install dependencies with `npm ci` inside `worker/`.
2. Create a Hyperdrive configuration using the scoped Supabase PostgreSQL
   connection. Disable query caching so blocks, suspensions and active sessions
   take effect on the next update.
3. Copy `wrangler.jsonc` to `wrangler.local.jsonc` and add a Hyperdrive
   binding named `DATABASE` with the configuration ID.
4. Configure `BOT_TOKEN`, `MODERATOR_IDS` and a random Telegram-compatible
   `WEBHOOK_SECRET` as Worker secrets. Keep OAuth and database credentials
   in the deployment environment.
5. Deploy and verify `GET /health`, then check that `POST /telegram`
   rejects an unauthenticated request. Verify a signed `/start` test before
   switching the Telegram webhook. Register the new endpoint with the matching
   secret, without dropping pending updates. After the cutover, suspend the
   Python service if it is no longer needed. It leaves an existing webhook
   for another deployment registered. To roll back, remove the Worker webhook
   without dropping pending updates, then start the Python service.

### Optional AI while waiting

Apply `worker/waiting-ai.sql` and `worker/waiting-context.sql` as the HushPair
table owner. Enable the cleanup job in `worker/waiting-context-cleanup.sql`
before deploying. The Worker uses its `AI` binding for Cloudflare Workers AI.
The bot starts in English and explains the AI option before a user opts in.
The model receives the current message and up to two recent AI exchanges
and replies in the user's language. Context expires after five minutes of
inactivity. A once-per-minute cleanup removes expired text. Stopping or
matching clears the context immediately. Each search allows up to 12 AI turns.

### Group-share unlock

Apply `worker/share-gate.sql` as the HushPair table owner before deploying.
After ten elapsed minutes in an AI or real-person chat, users need two verified
group shares to continue. They add the bot to two groups where promotion is
permitted and send `/share@HushPairChatBot` in each. HushPair posts only its
public invite and counts each group once after a successful send. Private
chat messages and partner details are excluded from the invite. The unlock is
one-time per profile. Stop, block, report, and profile deletion remain available.

### Required Telegram channel

To require an announcement-channel subscription, add the bot as an
administrator of that channel and set `REQUIRED_CHANNEL_ID` and
`REQUIRED_CHANNEL_URL` in the Worker. Use the numeric Telegram chat ID and a
working HTTPS join link. Membership is checked with Telegram before chat
access, including after a user taps **I joined**. Stop, report, block and
profile deletion remain available to users who leave the channel.
