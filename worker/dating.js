import { leave, pair, unblocked } from "./database.js";
import { needsShares, SHARE_HINT, SHARE_OPTIONS } from "./share-gate.js";

const active = "EXISTS (SELECT 1 FROM tg_connect.people WHERE uid=$1 AND dating AND NOT suspended)";
const mutual = `JOIN tg_connect.decisions d ON d.uid=$1 AND d.peer=p.uid
  JOIN tg_connect.decisions r ON r.uid=p.uid AND r.peer=$1`;

export async function datingCommand(c, command, args) {
  const { db, uid, reply, send, admitted, publicText, buttons } = c;
  switch (command) {
    case "profile": {
      if (!await admitted()) return reply("Use /start first.");
      const separator = args.indexOf("|");
      const nickname = args.slice(0, separator).trim();
      const bio = args.slice(separator + 1).trim();
      if (separator < 0 || !publicText(nickname, 30) || !publicText(bio, 200)) {
        return reply("Use /profile nickname | short bio. Leave out contact details and links.");
      }
      const rows = await db.rows(`UPDATE tg_connect.people SET nickname=$2,bio=$3,dating=TRUE
        WHERE uid=$1 AND NOT suspended RETURNING uid`, uid, nickname, bio);
      return reply(rows.length ? "💘 Your profile is out there. Use /browse to see who catches your eye, or /dating_off to go off the radar." : "Use /start first.");
    }
    case "dating_off": {
      const ended = await db.write(async () => {
        await db.rows("UPDATE tg_connect.people SET dating=FALSE WHERE uid=$1", uid);
        await db.rows("DELETE FROM tg_connect.invitations WHERE sender=$1 OR recipient=$1", uid);
        if (await db.value("SELECT mode FROM tg_connect.sessions WHERE uid=$1", uid) === "dating") return leave(db, uid);
      });
      if (ended) await send(ended, "Your partner left the chat.");
      return reply("🌙 Your dating profile is off the radar.");
    }
    case "browse": {
      if (!await db.value(`SELECT ${active}`, uid)) return reply("Use /start and /profile nickname | short bio to join dating.");
      const [row] = await db.rows(`SELECT public_id,nickname,bio FROM tg_connect.people p
        WHERE uid<>$1 AND dating AND NOT suspended AND ${unblocked}
        AND NOT EXISTS (SELECT 1 FROM tg_connect.decisions d WHERE d.uid=$1 AND d.peer=p.uid)
        ORDER BY uid LIMIT 1`, uid);
      if (!row) return reply("💫 No new faces right now. Check back for your next plot twist.");
      const code = row.public_id.replaceAll("-", "");
      return reply(`👀 ${row.nickname}\n${row.bio}`, buttons(["💘 Like", `like:${code}`], ["⏭ Pass", `pass:${code}`]));
    }
    case "matches": {
      const rows = await db.rows(`SELECT p.public_id,p.nickname FROM tg_connect.people p ${mutual}
        WHERE d.liked AND r.liked AND p.dating AND NOT p.suspended AND ${unblocked}
        AND ${active} ORDER BY p.uid LIMIT 20`, uid);
      if (!rows.length) return reply("💌 No mutual sparks yet. See who catches your eye with /browse.");
      return reply("💞 The feeling is mutual", { inline_keyboard: rows.map((r) => [{
        text: `Invite ${r.nickname} to chat`, callback_data: `invite:${r.public_id.replaceAll("-", "")}`,
      }]) });
    }
  }
}

export async function datingCallback(c, data) {
  const match = /^(like|pass|invite|accept|decline):([0-9a-f]{32})$/.exec(data ?? "");
  if (!match) return c.answer();
  const [, action, token] = match;
  const { db, uid, send, answer, edit, announce, buttons } = c;
  if ((action === "invite" || action === "accept") && await needsShares(db, uid)) {
    await answer();
    return c.reply(SHARE_HINT, SHARE_OPTIONS);
  }
  if (action === "like" || action === "pass") {
    const result = await db.write(async () => {
      const peer = await db.value(`SELECT p.uid FROM tg_connect.people p WHERE public_id=$2 AND p.uid<>$1
        AND p.dating AND NOT p.suspended AND ${unblocked} AND ${active}`, uid, token);
      if (!peer) return null;
      const liked = await db.value(`INSERT INTO tg_connect.decisions VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING liked`, uid, peer, action === "like");
      return { peer, matched: liked === true && await db.value(
        "SELECT liked FROM tg_connect.decisions WHERE uid=$1 AND peer=$2", peer, uid) };
    });
    if (!result) return answer("Profile unavailable.");
    await answer();
    await edit(result.matched ? "💞 They liked you back. See who it was in /matches." : "✨ Saved. Use /browse to keep looking.");
    if (result.matched) await send(result.peer, "💞 Someone you liked just liked you back. Open /matches.");
    return;
  }
  if (action === "invite") {
    const result = await db.write(async () => {
      const peer = await db.value(`SELECT p.uid FROM tg_connect.people p ${mutual}
        WHERE p.public_id=$2 AND d.liked AND r.liked AND p.dating AND NOT p.suspended
        AND ${unblocked} AND ${active}`, uid, token);
      if (!peer) return null;
      await db.rows("DELETE FROM tg_connect.invitations WHERE expires<=now()");
      const invitation = await db.value(`INSERT INTO tg_connect.invitations(sender,recipient) VALUES ($1,$2)
        ON CONFLICT DO NOTHING RETURNING token`, uid, peer);
      return { peer, invitation };
    });
    if (!result) return answer("Match unavailable.");
    if (!result.invitation) return answer("A chat invitation is already pending.");
    const name = await db.value("SELECT nickname FROM tg_connect.people WHERE uid=$1", uid);
    const code = result.invitation.replaceAll("-", "");
    const sent = await send(result.peer, `💌 ${name || "A match"} made the first move. You have 30 minutes to accept their chat invite.`,
      buttons(["Accept chat", `accept:${code}`], ["Decline", `decline:${code}`]));
    if (!sent) await db.rows("DELETE FROM tg_connect.invitations WHERE token=$1", result.invitation);
    return answer(sent ? "Invitation sent." : "This match is unavailable.");
  }
  const result = await db.write(async () => {
    const peer = await db.value(`SELECT sender FROM tg_connect.invitations
      WHERE token=$1 AND recipient=$2 AND expires>now()`, token, uid);
    if (!peer) return null;
    if (action === "decline") {
      await db.rows("DELETE FROM tg_connect.invitations WHERE token=$1", token);
      return { text: "Invitation declined." };
    }
    const available = await db.value(`SELECT EXISTS(SELECT 1 FROM tg_connect.people p
      WHERE p.uid=$2 AND p.dating AND NOT p.suspended AND ${unblocked} AND ${active}
      AND NOT EXISTS (SELECT 1 FROM tg_connect.sessions WHERE uid IN ($1,$2)))`, uid, peer);
    if (!available) return null;
    await db.rows("DELETE FROM tg_connect.invitations WHERE token=$1", token);
    await pair(db, uid, peer, "dating");
    return { peer, text: "Invitation accepted." };
  });
  await answer(result?.text ?? "Invitation expired or unavailable.");
  if (result) await edit(result.text);
  if (result?.peer) await announce(result.peer);
}
