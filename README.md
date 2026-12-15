# HushPair

<img src="assets/logo.png" alt="HushPair logo" width="112">

HushPair is an 18+ Telegram bot with text-only anonymous chat and opt-in dating. It is a software development and educational demonstration of consent-based matching, anonymous message relay, reporting, and moderation. The two matching flows share safety controls, and a user can participate in only one live chat at a time.

- In private chat, use `/start` to accept the age and conduct rules.
- Use `/find` for anonymous chat, `/next` to try another partner, and `/stop` to leave. Searches expire after 30 minutes.
- Use `/profile nickname | short bio`, `/browse`, and `/matches` for dating. Both users must like each other before either can send a chat invitation. The recipient must accept the invitation. Use `/dating_off` to hide the profile.
- Use `/block` or `/report` to stop contact with the current or most recent partner. Use `/delete_me` to remove a profile. Moderator accounts listed in `MODERATOR_IDS` can review report IDs with `/reports` and suspend an account with `/suspend <report ID>`.

Age is self-attested. The bot relays message text without forwarding identity metadata, rejects common contact details and links, and stores no chat history. It stores Telegram IDs for matching and safety. Report records, suspensions, and blocks made by other users can survive profile deletion.

## Run and deploy

Use a separate BotFather token. Create a private PostgreSQL schema named `tg_connect` and give the application role `USAGE` and `CREATE` there. The bot creates its tables on startup. The PostgreSQL connection should use SSL and a direct or session-pooled endpoint.

Copy `.env.example` to `.env`, fill the values, install with `python -m pip install -r requirements.txt`, and run `python app.py`. Local mode uses Telegram polling when no public URL is configured.

On Render, deploy using `render.yaml` and fill the three prompted environment variables. Render provides the public URL and generates a webhook secret. Verify `/health` returns `ok` and send `/start` in Telegram. Run only one instance per bot token. The free web service can sleep when idle, so the first response after inactivity may be delayed.
