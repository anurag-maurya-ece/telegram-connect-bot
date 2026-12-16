import { timingSafeEqual } from "node:crypto";
import { database, find, leave } from "./database.js";
import { datingCommand, datingCallback } from "./dating.js";
import { waitingReply } from "./waiting-ai.js";
import { needsShares, postInvite, SHARE_BUTTON, SHARE_HINT, SHARE_OPTIONS } from "./share-gate.js";

const MENU = "👀 So, what’s your type of trouble?\n\n🎲 Random Chat — meet someone new, one-on-one.\n💘 Dating — put your best line forward and see who likes you back.";
const WELCOME = "👀 Well, hello. Welcome to HushPair.\n\nA little banter? A surprise crush? Pick your vibe below. 💌\n\n🔞 Adults only. Keep it consensual. No harassment or sharing personal contact details.\n\nYour Telegram name and username stay private. After 10 minutes in a chat, continuing requires sharing HushPair in two groups. Real-person chats aren’t stored by HushPair.";
const RULES = "🛡 Safety & privacy\n\n/report — report and block your last partner.\n/block — prevent future matches with that person.\n/stop — end your chat or search.\n/delete_me — remove your profile. Safety reports and suspensions are retained.\n\n🔞 Adults only. Consent matters. No harassment, coercion, or sharing personal contact details.";
const NAVIGATION = new Set(["menu", "find", "next", "stop", "dating", "browse", "matches", "rules", "ai_info", "ai_on", "ai_context_on", "ai_off"]);
const CONTACT = /https?:\/\/|www\.|(?:t\.me|telegram\.me)\/|\b[a-z0-9-]+\.(?:com|net|org|in|me|gg|io)\b|@[\p{L}\p{N}_.]+|(?:\p{Nd}[\s().+-]*){7,}/iu;

export function publicText(value, limit) {
  return value.trim() !== "" && Array.from(value).length <= limit && !CONTACT.test(value);
}

export function buttons(...pairs) {
  return { inline_keyboard: [pairs.map(([text, callback_data]) => ({ text, callback_data }))] };
}

const home = buttons(["🎲 Random Chat", "nav:find"], ["💘 Dating", "nav:dating"]);
home.inline_keyboard.push([SHARE_BUTTON, { text: "🛡 Safety", callback_data: "nav:rules" }]);
const chatControls = buttons(["⏭ Next", "nav:next"], ["✋ Stop", "nav:stop"]);
const back = buttons(["🏠 Main menu", "nav:menu"]);

async function telegram(env, method, params) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  const data = await response.json();
  return data.ok ? data.result : null;
}

export async function channelAccess(env, uid) {
  if (!env.REQUIRED_CHANNEL_ID) return true;
  try {
    const member = await telegram(env, "getChatMember", { chat_id: env.REQUIRED_CHANNEL_ID, user_id: uid });
    if (!member) return null;
    return ["member", "administrator", "creator"].includes(member.status)
      || (member.status === "restricted" && member.is_member === true);
  } catch {
    return null;
  }
}

async function removeImage(env, message) {
  const chat_id = message.chat.id;
  let deleted = false;
  try {
    deleted = await telegram(env, "deleteMessage", { chat_id, message_id: message.message_id });
  } catch {
    // A failed deletion still leaves the image unrelayed.
  }
  const text = deleted
    ? "🛡 Photo removed. HushPair is text-only."
    : "🛡 HushPair is text-only. Please delete the photo from this chat.";
  await telegram(env, "sendMessage", { chat_id, text });
}

async function processUpdate(db, env, message, query) {
  const uid = (query?.from ?? message.from).id;
  const text = message.text ?? "";
  const send = async (chat_id, text, reply_markup) => {
    try {
      return Boolean(await telegram(env, "sendMessage", { chat_id, text, reply_markup }));
    } catch {
      return false;
    }
  };
  const reply = (text, markup) => send(uid, text, markup);
  const answer = (text) => telegram(env, "answerCallbackQuery", { callback_query_id: query.id, text });
  const edit = (text) => telegram(env, "editMessageText", { chat_id: uid, message_id: message.message_id, text });
  const exempt = query ? /^(?:nav:(?:stop|rules|ai_off)|delete_account)$/.test(query.data ?? "")
    : /^\/(?:stop|block|report|reports|suspend|delete_me)(?:@hushpairchatbot)?(?:\s|$)/i.test(text);
  const joined = exempt ? true : await channelAccess(env, uid);
  if (joined !== true) {
    if (query) await answer();
    return reply(joined === null ? "Couldn’t check channel membership right now. Please try again." : "💌 Join HushPair HQ to unlock the chat. Then tap I joined.", {
      inline_keyboard: [
        [{ text: "📣 Join HushPair HQ", url: env.REQUIRED_CHANNEL_URL }],
        [{ text: "✅ I joined", callback_data: "nav:joined" }, SHARE_BUTTON],
      ],
    });
  }
  const moderatorIds = new Set(env.MODERATOR_IDS.split(",").map((id) => id.trim()));
  const admitted = () => db.value("SELECT NOT suspended FROM tg_connect.people WHERE uid=$1", uid);
  const announce = async (peer) => {
    const connected = "💫 Plot twist: a real person’s here.\n\nMake the first move. Try ‘What’s the weirdest compliment you’ve ever received?’";
    const [a, b] = await Promise.all([reply(connected, chatControls), send(peer, connected, chatControls)]);
    if (a && b) return;
    await db.write(async () => {
      if (await db.value("SELECT peer FROM tg_connect.sessions WHERE uid=$1", uid) === String(peer)) {
        await leave(db, uid);
      }
    });
    if (a || b) await send(a ? uid : peer, "Your partner is unavailable.");
  };
  const context = { db, uid, send, reply, answer, edit, admitted, announce, buttons, publicText };

  const nav = query?.data?.startsWith("nav:") ? query.data.slice(4) : null;
  if (query && (NAVIGATION.has(nav) || nav === "joined")) await answer();
  else if (query) {
    if (query.data === "agree") {
      await db.rows("INSERT INTO tg_connect.people(uid) VALUES ($1) ON CONFLICT DO NOTHING", uid);
      await answer();
      const allowed = await admitted();
      return telegram(env, "editMessageText", { chat_id: uid, message_id: message.message_id,
        text: allowed ? MENU : "This account is suspended.", reply_markup: allowed ? home : undefined });
    }
    if (query.data === "delete_account") {
      const peer = await db.write(async () => {
        const ended = await leave(db, uid);
        await db.rows("UPDATE tg_connect.people SET last_peer=NULL WHERE last_peer=$1", uid);
        await db.rows("DELETE FROM tg_connect.blocks WHERE uid=$1", uid);
        await db.rows("DELETE FROM tg_connect.decisions WHERE uid=$1 OR peer=$1", uid);
        await db.rows("DELETE FROM tg_connect.invitations WHERE sender=$1 OR recipient=$1", uid);
        await db.rows("DELETE FROM tg_connect.share_receipts WHERE uid=$1", uid);
        await db.rows("DELETE FROM tg_connect.people WHERE uid=$1 AND NOT suspended", uid);
        await db.rows("UPDATE tg_connect.people SET nickname=NULL,bio=NULL,dating=FALSE,last_peer=NULL WHERE uid=$1", uid);
        return ended;
      });
      if (peer) await send(peer, "Your partner left the chat.");
      await answer();
      return edit("Profile removed. Safety reports and suspensions are retained.");
    }
    return datingCallback(context, query.data);
  }

  const match = /^\/([a-z_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text);
  const command = nav === "joined" ? "start" : (nav ?? match?.[1]);
  const args = match?.[3]?.trim() ?? "";
  if (match?.[2] && match[2].toLowerCase() !== "hushpairchatbot") return;

  switch (command) {
    case "start":
    case "help": {
      const suspended = await db.value("SELECT suspended FROM tg_connect.people WHERE uid=$1", uid);
      if (suspended === true) return reply("This account is suspended.");
      if (suspended === false) return reply(MENU, home);
      return reply(WELCOME, { inline_keyboard: [...buttons(["🔞 I’m 18+ · Let’s go", "agree"]).inline_keyboard, [SHARE_BUTTON]] });
    }
    case "menu":
      return admitted().then((allowed) => allowed ? reply(MENU, home) : reply("Use /start to join first."));
    case "rules":
      return reply(RULES, back);
    case "dating":
      if (!await admitted()) return reply("Use /start to join first.");
      return reply("💘 Dating\n\nSet a nickname and a short intro.\nExample: /profile ChaiFan | Chai, playlists, and bad jokes.\n\nLike each other to match. Chat begins when your match accepts an invite.", {
        inline_keyboard: [...buttons(["👀 Browse", "nav:browse"], ["💞 Matches", "nav:matches"]).inline_keyboard,
          ...back.inline_keyboard],
      });
    case "find":
    case "next": {
      if (!await admitted()) return reply("Use /start first.");
      if (await needsShares(db, uid)) return reply(SHARE_HINT, SHARE_OPTIONS);
      const { ended, busy, peer } = await find(db, uid, command === "next");
      if (ended) await send(ended, "Your partner left the chat.");
      if (busy) return reply("💬 You’re already in a chat.", chatControls);
      if (peer) return announce(peer);
      return reply("🎲 Looking for someone worth a ‘hey’…\n\nWe’ll ping you when a real person matches. Your search runs for 30 minutes.",
        env.AI ? buttons(["Chat while I wait", "nav:ai_info"], ["✋ Cancel search", "nav:stop"])
          : buttons(["✋ Cancel search", "nav:stop"]));
    }
    case "ai_on":
    case "ai_info":
      if (!env.AI || !await admitted()) return reply("Waiting chat is unavailable.");
      return reply("While you wait, you can chat with an AI. Cloudflare processes your messages. HushPair briefly keeps the last two exchanges so the AI can follow along. This context expires after 5 minutes of inactivity and is cleared when you stop or match. Your next partner won’t see it.",
        buttons(["Start AI chat", "nav:ai_context_on"], ["Keep waiting", "nav:ai_off"]));
    case "ai_context_on": {
      if (!env.AI || !await admitted()) return reply("Waiting chat is unavailable.");
      if (await needsShares(db, uid)) return reply(SHARE_HINT, SHARE_OPTIONS);
      const active = await db.value(`UPDATE tg_connect.queue SET ai_enabled=TRUE,ai_context_allowed=TRUE,
        ai_started_at=COALESCE(ai_started_at,now())
        WHERE uid=$1 AND joined>now()-interval '30 minutes' RETURNING uid`, uid);
      if (!active) return reply("Start a new search with /find when you’re ready.");
      return reply("✨ You’ve got my attention. What’s your opening line?", buttons(["Stop waiting chat", "nav:ai_off"]));
    }
    case "ai_off":
      await db.rows("UPDATE tg_connect.queue SET ai_enabled=FALSE,ai_context_allowed=FALSE,ai_context=NULL,ai_context_expires=NULL WHERE uid=$1", uid);
      return reply("Waiting chat is off. Your search will continue if it’s still active.");
    case "stop": {
      await needsShares(db, uid);
      const peer = await db.write(() => leave(db, uid));
      if (peer) await send(peer, "Your partner left the chat.");
      return reply("✋ Chat and search stopped.", home);
    }
    case "block":
    case "report": {
      const result = await db.write(async () => {
        const peer = await db.value("SELECT last_peer FROM tg_connect.people WHERE uid=$1", uid);
        if (!peer) return null;
        await db.rows("INSERT INTO tg_connect.blocks VALUES ($1,$2) ON CONFLICT DO NOTHING", uid, peer);
        const ended = await leave(db, uid);
        const reportId = command === "report" ? await db.value(
          "INSERT INTO tg_connect.reports(reporter,subject) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id", uid, peer) : null;
        return { ended, reportId };
      });
      if (!result) return reply("No recent partner.");
      if (result.ended) await send(result.ended, "Your partner left the chat.");
      if (result.reportId) {
        for (const moderator of moderatorIds) {
          await send(moderator, `New safety report #${result.reportId}. Use /reports to review.`);
        }
      }
      return reply(command === "report" ? "Blocked and reported." : "Blocked.");
    }
    case "reports": {
      if (!moderatorIds.has(String(uid))) return;
      const rows = await db.rows("SELECT id,subject FROM tg_connect.reports ORDER BY id DESC LIMIT 20");
      return reply(rows.length ? rows.map((r) => `Report #${r.id} · account ${r.subject}`).join("\n")
        + "\nUse /suspend <report ID> after review." : "No reports.");
    }
    case "suspend": {
      if (!moderatorIds.has(String(uid))) return;
      if (!/^[1-9][0-9]{0,17}$/.test(args)) return reply("Use /suspend <report ID>.");
      const result = await db.write(async () => {
        const subject = await db.value("SELECT subject FROM tg_connect.reports WHERE id=$1", args);
        if (!subject) return null;
        await db.rows(`INSERT INTO tg_connect.people(uid,suspended) VALUES ($1,TRUE)
          ON CONFLICT(uid) DO UPDATE SET suspended=TRUE,dating=FALSE`, subject);
        return { peer: await leave(db, subject) };
      });
      if (!result) return reply("Report not found.");
      if (result.peer) await send(result.peer, "Your partner left the chat.");
      return reply("Reported account suspended.");
    }
    case "delete_me":
      return reply("Delete your profile, dating decisions and blocks? Safety reports are retained for moderation.",
        buttons(["Delete my profile", "delete_account"]));
    case "profile": case "browse": case "matches": case "dating_off":
      return datingCommand(context, command, args);
    default:
      if (!text || text.startsWith("/")) return reply("This bot supports text only. Use /help for commands.");
  }

  if (!await admitted()) return reply("Use /start first.");
  if (await needsShares(db, uid)) return reply(SHARE_HINT, SHARE_OPTIONS);
  const peer = await db.value("SELECT peer FROM tg_connect.sessions WHERE uid=$1", uid);
  if (!peer) {
    if (await waitingReply({ db, ai: env.AI, uid, text, reply, publicText })) return;
    return reply("Use /find for anonymous chat or /matches for dating.");
  }
  if (!publicText(text, 1000)) return reply("Send text up to 1,000 characters without links or contact details.");
  if (!await send(peer, text)) {
    await db.write(async () => {
      if (await db.value("SELECT peer FROM tg_connect.sessions WHERE uid=$1", uid) === peer) await leave(db, uid);
    });
    return reply("Your partner is unavailable. Chat ended.");
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") return new Response("ok");
    if (request.method !== "POST" || pathname !== "/telegram") return new Response("Not found", { status: 404 });
    const provided = Buffer.from(request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "");
    const expected = Buffer.from(env.WEBHOOK_SECRET ?? "");
    if (expected.length < 32 || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return new Response("Unauthorized", { status: 401 });
    }
    let update;
    try { update = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
    const query = update.callback_query;
    const message = query?.message ?? update.message;
    const groupShare = !query && message?.from && !message.from.is_bot
      && ["group", "supergroup"].includes(message.chat?.type)
      && /^\/share@hushpairchatbot\s*$/i.test(message.text ?? "");
    if (groupShare) {
      const db = database(env);
      try {
        await db.connect();
        await postInvite(db, message, async (chat_id, text) => {
          try { return Boolean(await telegram(env, "sendMessage", { chat_id, text })); } catch { return false; }
        });
        return new Response("ok");
      } catch (error) {
        console.error("Group share failed", error.code ?? error.name);
        return new Response("Group share failed", { status: 503 });
      } finally {
        try { await db.close(); } catch { /* connection was already closed */ }
      }
    }
    if (message?.chat?.type !== "private" || !(query?.from ?? message.from)) return new Response("ok");
    if (!query && (message.photo || message.document?.mime_type?.startsWith("image/"))) {
      await removeImage(env, message).catch(() => {});
      return new Response("ok");
    }

    const db = database(env);
    try {
      await db.connect();
      const sent = await processUpdate(db, env, message, query);
      if (sent === false && /^\/(?:start|help)(?:\b|@)/.test(message.text ?? "") && !query) {
        return new Response("Telegram delivery failed", { status: 502 });
      }
      return new Response("ok");
    } catch (error) {
      console.error("Webhook processing failed", error.code ?? error.name);
      return new Response("Webhook processing failed", { status: 503 });
    } finally {
      try { await db.close(); } catch { /* connection was already closed */ }
    }
  },
};
