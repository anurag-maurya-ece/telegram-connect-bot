import { timingSafeEqual } from "node:crypto";
import { database, find, leave } from "./database.js";
import { datingCommand, datingCallback } from "./dating.js";

const MENU = "👀 HushPair mein kya scene hai?\n\n🎲 Random Chat — kisi naye insaan se one-on-one baat.\n💘 Dating — profile banao aur mutual match ke baad chat invite bhejo.";
const WELCOME = "👀 HushPair mein welcome.\n\nLate-night bakbak ya unexpected connection? Pick your vibe.\n\n🔞 18+ only. Respect rakho. Harassment, sexual content aur personal details share karna allowed nahi hai.\n\nTumhara Telegram naam aur username partner ko nahi dikhte. Chat text save nahi hota. Telegram IDs matching, blocks aur reports ke liye use hote hain.";
const RULES = "🛡 Safety & privacy\n\n/report — last partner ko report aur block karo.\n/block — dobara match hone se roko.\n/stop — chat ya search band karo.\n/delete_me — profile hatao. Safety reports aur suspensions moderation ke liye retain hote hain.\n\n18+ only. Personal info, harassment aur sexual content allowed nahi hai.";
const NAVIGATION = new Set(["menu", "find", "next", "stop", "dating", "browse", "matches", "rules"]);
const CONTACT = /https?:\/\/|www\.|(?:t\.me|telegram\.me)\/|\b[a-z0-9-]+\.(?:com|net|org|in|me|gg|io)\b|@[\p{L}\p{N}_.]+|(?:\p{Nd}[\s().+-]*){7,}/iu;

export function publicText(value, limit) {
  return value.trim() !== "" && Array.from(value).length <= limit && !CONTACT.test(value);
}

export function buttons(...pairs) {
  return { inline_keyboard: [pairs.map(([text, callback_data]) => ({ text, callback_data }))] };
}

const home = buttons(["🎲 Random Chat", "nav:find"], ["💘 Dating", "nav:dating"]);
home.inline_keyboard.push(buttons(["🛡 Safety", "nav:rules"]).inline_keyboard[0]);
const chatControls = buttons(["⏭ Next", "nav:next"], ["✋ Stop", "nav:stop"]);
const back = buttons(["🏠 Main menu", "nav:menu"]);

async function telegram(env, method, params) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(8000),
  });
  return response.ok && (await response.json()).ok === true;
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
    ? "🛡 Photo hata di. HushPair par sirf text chat allowed hai."
    : "🛡 Sirf text chat allowed hai. Is photo ko Telegram se manually delete kar do.";
  await telegram(env, "sendMessage", { chat_id, text });
}

async function processUpdate(db, env, message, query) {
  const uid = (query?.from ?? message.from).id;
  const text = message.text ?? "";
  const send = async (chat_id, text, reply_markup) => {
    try {
      return await telegram(env, "sendMessage", { chat_id, text, reply_markup });
    } catch {
      return false;
    }
  };
  const reply = (text, markup) => send(uid, text, markup);
  const answer = (text) => telegram(env, "answerCallbackQuery", { callback_query_id: query.id, text });
  const edit = (text) => telegram(env, "editMessageText", { chat_id: uid, message_id: message.message_id, text });
  const moderatorIds = new Set(env.MODERATOR_IDS.split(",").map((id) => id.trim()));
  const admitted = () => db.value("SELECT NOT suspended FROM tg_connect.people WHERE uid=$1", uid);
  const announce = async (peer) => {
    const connected = "⚡ Partner mil gaya!\n\nIcebreaker chahiye? Pucho: ‘Aaj ka sabse random thought kya tha?’";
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
  if (query && NAVIGATION.has(nav)) await answer();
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
  const command = nav ?? match?.[1];
  const args = match?.[3]?.trim() ?? "";
  if (match?.[2] && match[2].toLowerCase() !== "hushpairchatbot") return;

  switch (command) {
    case "start":
    case "help": {
      const suspended = await db.value("SELECT suspended FROM tg_connect.people WHERE uid=$1", uid);
      if (suspended === true) return reply("This account is suspended.");
      if (suspended === false) return reply(MENU, home);
      return reply(WELCOME, buttons(["🔞 I’m 18+ · Let’s go", "agree"]));
    }
    case "menu":
      return admitted().then((allowed) => allowed ? reply(MENU, home) : reply("Pehle /start se join karo."));
    case "rules":
      return reply(RULES, back);
    case "dating":
      if (!await admitted()) return reply("Pehle /start se join karo.");
      return reply("💘 Dating\n\nApna nickname aur ek short intro set karo.\nExample: /profile ChaiFan | Chai, playlists aur bad jokes.\n\nDono ek dusre ko like karein tab match hoga. Chat invite accept hone ke baad hi baat shuru hogi.", {
        inline_keyboard: [...buttons(["👀 Browse", "nav:browse"], ["💞 Matches", "nav:matches"]).inline_keyboard,
          ...back.inline_keyboard],
      });
    case "find":
    case "next": {
      if (!await admitted()) return reply("Use /start first.");
      const { ended, busy, peer } = await find(db, uid, command === "next");
      if (ended) await send(ended, "Your partner left the chat.");
      if (busy) return reply("💬 Ek chat already chal rahi hai.", chatControls);
      if (peer) return announce(peer);
      return reply("🎲 Partner dhoondh rahe hain…\n\nMatch milte hi yahin ping aayega. Search 30 minutes tak chalegi.", buttons(["✋ Cancel search", "nav:stop"]));
    }
    case "stop": {
      const peer = await db.write(() => leave(db, uid));
      if (peer) await send(peer, "Your partner left the chat.");
      return reply("✋ Chat aur search band.", home);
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
  const peer = await db.value("SELECT peer FROM tg_connect.sessions WHERE uid=$1", uid);
  if (!peer) return reply("Use /find for anonymous chat or /matches for dating.");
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
