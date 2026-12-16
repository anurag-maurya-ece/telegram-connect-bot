const MODEL = "@cf/meta/llama-3.2-3b-instruct";

const STYLE = `You are HushPair's AI waiting companion. The user has opted in while waiting for a real person.
Reply in the language and script the user just used, including mixed-language phrasing when they use it.
Match their level of formality, not aggression. Keep it brief, casual, and specific to what they wrote.
Use English if you cannot identify the language. Sound conversational without claiming to be a human,
a matched partner, or to have real-world experiences or personal contact details. If asked, say you are AI.
Handle normal conversation and questions. Do not mirror threats, harassment or sexual content.
Do not request personal contact details, offer off-platform contact, or share links.`;

export async function waitingReply({ db, ai, uid, text, reply, publicText }) {
  if (!ai) return false;
  const enabled = await db.value(`SELECT ai_enabled FROM tg_connect.queue
    WHERE uid=$1 AND joined>now()-interval '30 minutes'`, uid);
  if (!enabled) return false;
  if (!publicText(text, 500)) {
    await reply("Send up to 500 characters without links or contact details.");
    return true;
  }
  const turn = await db.value(`UPDATE tg_connect.queue SET ai_turns=ai_turns+1,ai_last_turn=now()
    WHERE uid=$1 AND ai_enabled AND joined>now()-interval '30 minutes' AND ai_turns<12
    AND (ai_last_turn IS NULL OR ai_last_turn<now()-interval '3 seconds') RETURNING ai_last_turn::text`, uid);
  if (!turn) {
    await reply("Give it a moment. Waiting chat is limited to 12 replies per search.");
    return true;
  }
  let answer;
  let deadline;
  try {
    const result = await Promise.race([
      ai.run(MODEL, {
        messages: [{ role: "system", content: STYLE }, { role: "user", content: text }],
        max_tokens: 120,
        temperature: 0.7,
      }),
      new Promise((resolve) => { deadline = setTimeout(resolve, 6500); }),
    ]);
    answer = result?.response?.trim();
  } catch {
    // Real-person matching remains available when inference fails or free quota runs out.
  } finally {
    clearTimeout(deadline);
  }
  if (await db.value(`SELECT ai_enabled FROM tg_connect.queue WHERE uid=$1 AND ai_last_turn=$2
    AND joined>now()-interval '30 minutes'`, uid, turn)) {
    await reply(answer && publicText(answer, 650)
      ? answer : "That reply didn’t go through. You’re still in the search for a real person.");
  }
  return true;
}
