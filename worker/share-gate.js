export const SHARE_HINT = "💌 Ten minutes already? To keep chatting, share HushPair in two different groups where invite posts are welcome. Add @HushPairChatBot to each group and send /share@HushPairChatBot there. Then come back here.";

export const SHARE_BUTTON = {
  text: "💌 Share HushPair",
  url: "https://t.me/share/url?url=https%3A%2F%2Ft.me%2FHushPairChatBot",
};
export const SHARE_OPTIONS = { inline_keyboard: [
  [SHARE_BUTTON],
  [{ text: "➕ Add bot to a group to verify", url: "https://t.me/HushPairChatBot?startgroup=share" }],
] };

export async function needsShares(db, uid) {
  await db.rows(`UPDATE tg_connect.people SET share_due=TRUE WHERE uid=$1 AND NOT share_due AND (
    EXISTS (SELECT FROM tg_connect.sessions WHERE uid=$1 AND started_at<=now()-interval '10 minutes')
    OR EXISTS (SELECT FROM tg_connect.queue WHERE uid=$1 AND ai_enabled
      AND ai_started_at<=now()-interval '10 minutes' AND joined>now()-interval '30 minutes')
  )`, uid);
  return db.value(`SELECT share_due AND
    (SELECT count(*) FROM tg_connect.share_receipts WHERE uid=$1 AND posted)<2
    FROM tg_connect.people WHERE uid=$1`, uid);
}

export async function postInvite(db, message, send) {
  const uid = message.from.id;
  const group = message.chat.id;
  const reserved = await db.value(`INSERT INTO tg_connect.share_receipts(uid,group_id)
    SELECT $1,$2 FROM tg_connect.people WHERE uid=$1 AND NOT suspended
    AND (SELECT count(*) FROM tg_connect.share_receipts WHERE uid=$1 AND posted)<2
    ON CONFLICT (uid,group_id) DO UPDATE SET created_at=now()
      WHERE NOT share_receipts.posted AND share_receipts.created_at<now()-interval '2 minutes'
    RETURNING TRUE`, uid, group);
  if (!reserved) return;
  const delivered = await send(group, "👀 Plot twist: the best conversation in your DMs might be with someone you haven’t met. 💌 HushPair is an 18+ anonymous chat and dating bot.\n\nhttps://t.me/HushPairChatBot");
  if (!delivered) {
    await db.rows("DELETE FROM tg_connect.share_receipts WHERE uid=$1 AND group_id=$2 AND NOT posted", uid, group);
    return;
  }
  await db.rows("UPDATE tg_connect.share_receipts SET posted=TRUE WHERE uid=$1 AND group_id=$2", uid, group);
  const count = await db.value("SELECT count(*) FROM tg_connect.share_receipts WHERE uid=$1 AND posted", uid);
  await send(uid, Number(count) >= 2 ? "💌 2/2 shares verified. You’re good to keep chatting." : "💌 1/2 shares verified. One more different group to go.");
}
