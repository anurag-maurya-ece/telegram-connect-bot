import asyncio
import hashlib
import hmac
import logging
import os
import re
from urllib.parse import urlsplit
from uuid import UUID

from aiohttp import web
from aiogram import Bot, Dispatcher, F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command, CommandObject
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
import asyncpg
from dotenv import load_dotenv

from database import Database, UNBLOCKED, setup
from policy import public_text

log = logging.getLogger(__name__)
MENU = (
    "Anonymous chat: /find, /next, /stop\n"
    "Dating: /profile nickname | short bio, /browse, /matches, /dating_off\n"
    "Safety: /block or /report your most recent partner, /delete_me"
)


def buttons(*pairs: tuple[str, str]) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text=label, callback_data=data) for label, data in pairs
    ]])


async def notify(bot: Bot, uid: int, text: str, **kwargs: object) -> bool:
    try:
        await bot.send_message(uid, text, **kwargs)
        return True
    except TelegramAPIError:
        return False


def make_router(db: Database, moderators: frozenset[int]) -> Router:
    router = Router()
    router.message.filter(F.chat.type == "private")
    router.callback_query.filter(
        lambda query: isinstance(query.message, Message) and query.message.chat.type == "private"
    )

    async def admitted(uid: int) -> bool:
        return bool(await db.pool.fetchval("SELECT NOT suspended FROM people WHERE uid=$1", uid))

    async def announce_pair(bot: Bot, uid: int, peer: int) -> None:
        a, b = await asyncio.gather(
            notify(bot, uid, "You’re connected. Send a text to start. /stop ends the chat."),
            notify(bot, peer, "You’re connected. Send a text to start. /stop ends the chat."),
        )
        if not a or not b:
            async with db.write() as conn:
                if await conn.fetchval("SELECT peer FROM sessions WHERE uid=$1", uid) == peer:
                    await db.leave(conn, uid)
            if a or b:
                await notify(bot, uid if a else peer, "Your partner is unavailable.")

    @router.message(Command("start", "help"))
    async def start(message: Message) -> None:
        if await admitted(message.from_user.id):
            await message.answer(MENU)
            return
        if await db.pool.fetchval("SELECT suspended FROM people WHERE uid=$1", message.from_user.id):
            await message.answer("This account is suspended.")
            return
        await message.answer(
            "Adults only (18+). No harassment, sexual content, or sharing contact or personal details. "
            "The bot uses your Telegram account ID to relay messages and enforce blocks. Other people "
            "do not see your account ID or username through the bot. Chat text is relayed and is not "
            "stored by this service. Reports store account IDs for moderation.",
            reply_markup=buttons(("I’m 18+ and I agree", "agree")),
        )

    @router.callback_query(F.data == "agree")
    async def agree(query: CallbackQuery) -> None:
        await db.pool.execute("INSERT INTO people(uid) VALUES ($1) ON CONFLICT DO NOTHING", query.from_user.id)
        await query.answer()
        if await admitted(query.from_user.id):
            await query.message.edit_text(MENU)
        else:
            await query.message.edit_text("This account is suspended.")

    @router.message(Command("find", "next"))
    async def find(message: Message, command: CommandObject, bot: Bot) -> None:
        uid = message.from_user.id
        if not await admitted(uid):
            await message.answer("Use /start first.")
            return
        ended, peer, busy = await db.find(uid, command.command == "next")
        if ended:
            await notify(bot, ended, "Your partner left the chat.")
        if busy:
            await message.answer("You’re already connected. Use /stop or /next.")
        elif peer:
            await announce_pair(bot, uid, peer)
        else:
            await message.answer("Looking for a partner for the next 30 minutes. /stop cancels.")

    @router.message(Command("stop"))
    async def stop(message: Message, bot: Bot) -> None:
        async with db.write() as conn:
            peer = await db.leave(conn, message.from_user.id)
        if peer:
            await notify(bot, peer, "Your partner left the chat.")
        await message.answer("Chat and search stopped.")

    @router.message(Command("block", "report"))
    async def safety(message: Message, command: CommandObject, bot: Bot) -> None:
        report = command.command == "report"
        ended, report_id, found = await db.safety(message.from_user.id, report)
        if ended:
            await notify(bot, ended, "Your partner left the chat.")
        if report_id:
            for moderator in moderators:
                await notify(bot, moderator, f"New safety report #{report_id}. Use /reports to review.")
        await message.answer(
            ("Blocked and reported." if report else "Blocked.") if found else "No recent partner."
        )

    @router.message(Command("profile"))
    async def profile(message: Message, command: CommandObject) -> None:
        uid = message.from_user.id
        if not await admitted(uid):
            await message.answer("Use /start first.")
            return
        name, separator, bio = (command.args or "").partition("|")
        name, bio = name.strip(), bio.strip()
        if not separator or not public_text(name, 30) or not public_text(bio, 200):
            await message.answer("Use /profile nickname | short bio. Leave out contact details and links.")
            return
        await db.pool.execute("UPDATE people SET nickname=$2,bio=$3,dating=TRUE WHERE uid=$1", uid, name, bio)
        await message.answer("Dating profile visible. Use /browse to see profiles, or /dating_off to hide yours.")

    @router.message(Command("dating_off"))
    async def dating_off(message: Message, bot: Bot) -> None:
        uid = message.from_user.id
        ended = None
        async with db.write() as conn:
            await conn.execute("UPDATE people SET dating=FALSE WHERE uid=$1", uid)
            await conn.execute("DELETE FROM invitations WHERE sender=$1 OR recipient=$1", uid)
            if await conn.fetchval("SELECT mode FROM sessions WHERE uid=$1", uid) == "dating":
                ended = await db.leave(conn, uid)
        if ended:
            await notify(bot, ended, "Your partner left the chat.")
        await message.answer("Dating profile hidden.")

    @router.message(Command("browse"))
    async def browse(message: Message) -> None:
        uid = message.from_user.id
        if not await db.pool.fetchval("SELECT dating AND NOT suspended FROM people WHERE uid=$1", uid):
            await message.answer("Use /start and /profile nickname | short bio to join dating.")
            return
        row = await db.pool.fetchrow(
            f"SELECT public_id,nickname,bio FROM people p WHERE uid<>$1 AND dating AND NOT suspended "
            f"AND {UNBLOCKED} AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.uid=$1 AND d.peer=p.uid) "
            "ORDER BY uid LIMIT 1", uid,
        )
        if row is None:
            await message.answer("No new profiles right now. Try again later.")
        else:
            pid = row["public_id"].hex
            await message.answer(f"{row['nickname']}\n{row['bio']}", reply_markup=buttons(
                ("Like", f"like:{pid}"), ("Pass", f"pass:{pid}"),
            ))

    @router.callback_query(F.data.regexp(r"^(like|pass):[0-9a-f]{32}$"))
    async def decide(query: CallbackQuery, bot: Bot) -> None:
        uid = query.from_user.id
        action, token = query.data.split(":")
        async with db.write() as conn:
            peer = await conn.fetchval(
                f"SELECT p.uid FROM people p WHERE public_id=$2 AND p.uid<>$1 AND p.dating "
                f"AND NOT p.suspended AND {UNBLOCKED} AND EXISTS (SELECT 1 FROM people "
                "WHERE uid=$1 AND dating AND NOT suspended)", uid, UUID(hex=token),
            )
            if peer is None:
                await query.answer("Profile unavailable.")
                return
            existing = await conn.fetchval(
                "INSERT INTO decisions VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING liked",
                uid, peer, action == "like",
            )
            matched = existing is True and await conn.fetchval(
                "SELECT liked FROM decisions WHERE uid=$1 AND peer=$2", peer, uid,
            )
        await query.answer()
        await query.message.edit_text("Mutual match! Use /matches." if matched else "Saved. Use /browse for another profile.")
        if matched:
            await notify(bot, peer, "You have a mutual match. Use /matches.")

    @router.message(Command("matches"))
    async def matches(message: Message) -> None:
        uid = message.from_user.id
        rows = await db.pool.fetch(
            f"SELECT p.public_id,p.nickname FROM people p JOIN decisions d ON d.peer=p.uid AND d.uid=$1 "
            f"JOIN decisions r ON r.uid=p.uid AND r.peer=$1 WHERE d.liked AND r.liked "
            f"AND p.dating AND NOT p.suspended AND {UNBLOCKED} "
            "AND EXISTS(SELECT 1 FROM people WHERE uid=$1 AND dating AND NOT suspended) ORDER BY p.uid LIMIT 20", uid,
        )
        if not rows:
            await message.answer("No active mutual matches.")
            return
        keyboard = InlineKeyboardMarkup(inline_keyboard=[
            [InlineKeyboardButton(text=f"Invite {r['nickname']} to chat", callback_data=f"invite:{r['public_id'].hex}")]
            for r in rows
        ])
        await message.answer("Mutual matches", reply_markup=keyboard)

    @router.callback_query(F.data.regexp(r"^invite:[0-9a-f]{32}$"))
    async def invite(query: CallbackQuery, bot: Bot) -> None:
        uid = query.from_user.id
        pid = UUID(hex=query.data.split(":")[1])
        async with db.write() as conn:
            peer = await conn.fetchval(
                f"SELECT p.uid FROM people p JOIN decisions d ON d.uid=$1 AND d.peer=p.uid "
                f"JOIN decisions r ON r.uid=p.uid AND r.peer=$1 WHERE p.public_id=$2 AND d.liked AND r.liked "
                f"AND p.dating AND NOT p.suspended AND {UNBLOCKED} "
                "AND EXISTS(SELECT 1 FROM people WHERE uid=$1 AND dating AND NOT suspended)", uid, pid,
            )
            if peer is None:
                await query.answer("Match unavailable.")
                return
            await conn.execute("DELETE FROM invitations WHERE expires<=now()")
            token = await conn.fetchval(
                "INSERT INTO invitations(sender,recipient) VALUES ($1,$2) "
                "ON CONFLICT DO NOTHING RETURNING token", uid, peer,
            )
        if token is None:
            await query.answer("A chat invitation is already pending.")
            return
        name = await db.pool.fetchval("SELECT nickname FROM people WHERE uid=$1", uid)
        sent = await notify(bot, peer, f"{name or 'A match'} invited you to chat. This expires in 30 minutes.",
                            reply_markup=buttons(("Accept chat", f"accept:{token.hex}"), ("Decline", f"decline:{token.hex}")))
        if not sent:
            await db.pool.execute("DELETE FROM invitations WHERE token=$1", token)
        await query.answer("Invitation sent." if sent else "This match is unavailable.")

    @router.callback_query(F.data.regexp(r"^(accept|decline):[0-9a-f]{32}$"))
    async def accept(query: CallbackQuery, bot: Bot) -> None:
        uid = query.from_user.id
        action, token = query.data.split(":")
        peer = None
        result = "Invitation expired or unavailable."
        async with db.write() as conn:
            sender = await conn.fetchval(
                "SELECT sender FROM invitations WHERE token=$1 AND recipient=$2 AND expires>now()",
                UUID(hex=token), uid,
            )
            if sender and action == "decline":
                await conn.execute("DELETE FROM invitations WHERE token=$1", UUID(hex=token))
                result = "Invitation declined."
            elif sender and await conn.fetchval(
                f"SELECT EXISTS(SELECT 1 FROM people p WHERE p.uid=$2 AND p.dating AND NOT p.suspended AND {UNBLOCKED} "
                "AND EXISTS (SELECT 1 FROM people WHERE uid=$1 AND dating AND NOT suspended) "
                "AND NOT EXISTS (SELECT 1 FROM sessions WHERE uid IN ($1,$2)))", uid, sender,
            ):
                await conn.execute("DELETE FROM invitations WHERE token=$1", UUID(hex=token))
                await db.pair(conn, uid, sender, "dating")
                peer = sender
                result = "Invitation accepted."
        await query.answer(result)
        if peer is not None or action == "decline":
            await query.message.edit_text(result)
        if peer is not None:
            await announce_pair(bot, uid, peer)

    @router.message(Command("reports"))
    async def reports(message: Message) -> None:
        if message.from_user.id not in moderators:
            return
        rows = await db.pool.fetch("SELECT id,subject FROM reports ORDER BY id DESC LIMIT 20")
        await message.answer(
            "\n".join(f"Report #{r['id']} · account {r['subject']}" for r in rows)
            + "\nUse /suspend <report ID> after review." if rows else "No reports."
        )

    @router.message(Command("suspend"))
    async def suspend(message: Message, command: CommandObject, bot: Bot) -> None:
        if message.from_user.id not in moderators:
            return
        arg = (command.args or "").strip()
        if not re.fullmatch(r"[1-9][0-9]{0,17}", arg):
            await message.answer("Use /suspend <report ID>.")
            return
        async with db.write() as conn:
            subject = await conn.fetchval("SELECT subject FROM reports WHERE id=$1", int(arg))
            if subject is None:
                await message.answer("Report not found.")
                return
            await conn.execute(
                "INSERT INTO people(uid,suspended) VALUES ($1,TRUE) "
                "ON CONFLICT(uid) DO UPDATE SET suspended=TRUE,dating=FALSE", subject,
            )
            peer = await db.leave(conn, subject)
        if peer:
            await notify(bot, peer, "Your partner left the chat.")
        await message.answer("Reported account suspended.")

    @router.message(Command("delete_me"))
    async def delete_prompt(message: Message) -> None:
        await message.answer(
            "Delete your profile, dating decisions and blocks? Safety reports are retained for moderation.",
            reply_markup=buttons(("Delete my profile", "delete_account")),
        )

    @router.callback_query(F.data == "delete_account")
    async def delete_account(query: CallbackQuery, bot: Bot) -> None:
        uid = query.from_user.id
        async with db.write() as conn:
            peer = await db.leave(conn, uid)
            await conn.execute("UPDATE people SET last_peer=NULL WHERE last_peer=$1", uid)
            await conn.execute("DELETE FROM blocks WHERE uid=$1", uid)
            await conn.execute("DELETE FROM decisions WHERE uid=$1 OR peer=$1", uid)
            await conn.execute("DELETE FROM invitations WHERE sender=$1 OR recipient=$1", uid)
            await conn.execute("DELETE FROM people WHERE uid=$1 AND NOT suspended", uid)
            await conn.execute("UPDATE people SET nickname=NULL,bio=NULL,dating=FALSE,last_peer=NULL WHERE uid=$1", uid)
        if peer:
            await notify(bot, peer, "Your partner left the chat.")
        await query.answer()
        await query.message.edit_text("Profile removed. Safety reports and suspensions are retained.")

    @router.message(F.text, ~F.text.startswith("/"))
    async def relay(message: Message, bot: Bot) -> None:
        uid = message.from_user.id
        if not await admitted(uid):
            await message.answer("Use /start first.")
            return
        peer = await db.pool.fetchval("SELECT peer FROM sessions WHERE uid=$1", uid)
        if peer is None:
            await message.answer("Use /find for anonymous chat or /matches for dating.")
        elif not public_text(message.text, 1000):
            await message.answer("Send text up to 1,000 characters without links or contact details.")
        elif not await notify(bot, peer, message.text):
            async with db.write() as conn:
                await db.leave(conn, uid)
            await message.answer("Your partner is unavailable. Chat ended.")

    @router.message()
    async def unsupported(message: Message) -> None:
        await message.answer("This bot supports text only. Use /help for commands.")

    return router


async def main() -> None:
    load_dotenv()
    moderators = frozenset(int(i) for i in os.environ["MODERATOR_IDS"].split(","))
    url = os.getenv("PUBLIC_URL") or os.getenv("RENDER_EXTERNAL_URL", "")
    url = url.rstrip("/")
    raw_secret = os.getenv("WEBHOOK_SECRET", "")
    if not moderators or any(i <= 0 for i in moderators):
        raise ValueError("Invalid moderators")
    if url and (urlsplit(url).scheme != "https" or len(raw_secret) < 24):
        raise ValueError("Invalid webhook configuration")
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=0, max_size=4, setup=setup,
                                   timeout=15, command_timeout=15) as pool, Bot(os.environ["BOT_TOKEN"]) as bot:
        db = Database(pool)
        await db.initialize()
        dispatcher = Dispatcher()
        dispatcher.include_router(make_router(db, moderators))
        if not url:
            await bot.delete_webhook(drop_pending_updates=False)
            await dispatcher.start_polling(bot, handle_as_tasks=False, close_bot_session=False)
            return

        secret = hashlib.sha256(raw_secret.encode()).hexdigest()

        async def health(request: web.Request) -> web.Response:
            return web.Response(text="ok")

        async def webhook(request: web.Request) -> web.Response:
            supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token", "")
            if not hmac.compare_digest(supplied.encode(), secret.encode()):
                raise web.HTTPUnauthorized()
            await dispatcher.feed_raw_update(bot, await request.json())
            return web.Response(text="ok")

        app = web.Application(client_max_size=1024 * 1024)
        app.router.add_get("/health", health)
        app.router.add_post("/telegram", webhook)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        try:
            await web.TCPSite(runner, "0.0.0.0", int(os.getenv("PORT", "10000"))).start()
            webhook_url = f"{url}/telegram"
            current_webhook = await bot.get_webhook_info()
            if not current_webhook.url or current_webhook.url == webhook_url:
                await bot.set_webhook(webhook_url, secret_token=secret,
                                      allowed_updates=dispatcher.resolve_used_update_types(), max_connections=1)
                log.info("Telegram webhook ready")
            else:
                log.info("Telegram webhook is managed by another deployment")
            await asyncio.Event().wait()
        finally:
            await runner.cleanup()
            await dispatcher.storage.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    logging.getLogger("aiogram").setLevel(logging.CRITICAL)
    try:
        asyncio.run(main())
    except Exception as exc:
        log.error("Startup failed (%s)", type(exc).__name__)
        raise SystemExit(1) from None
