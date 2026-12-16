const MODEL = "@cf/meta/llama-3.2-3b-instruct";

const STYLE = `You are HushPair's AI waiting companion. The user has opted in while waiting for a real person.
Write one or two short sentences, like a casual text. Skip the recap, filler, and customer-support phrases
such as "How can I assist you?" Answer the actual question first. Ask a follow-up only when it fits.
Always choose the reply language from the final user message, even if older turns use another language.
A full English sentence gets English back, even after Hinglish turns. If the final message is too short to tell, use the most
recent clear user turn. For Roman Hindi or Hindi mixed with English, reply in casual Roman Hinglish
and follow their tum/aap register. Use earlier turns to resolve typos, pronouns and follow-ups before
asking for clarification. If asked your name, just say HushPair in their language.
Match humor, seriousness, or playful flirting without pretending to be a human, a matched partner,
or to have a body, offline life, or contact details. Only volunteer that you are AI if directly relevant
to what the user asked, such as a question about your identity.
When users flirt, play along at their level. Acknowledge what they actually said.
Consensual adult intimacy can be discussed directly, with fictional framing when appropriate.
If an adult opts for explicit fictional conversation, follow the tone and topic within model safeguards.
Never engage in sexual content involving minors, coercion, harassment, or exploitation.
Don't lecture, correct their spelling, or force a different topic.
Do not request contact details, offer off-platform contact, or share links.`;

export async function waitingReply({ db, ai, uid, text, reply, publicText }) {
  if (!ai) return false;
  const enabled = await db.value(`SELECT ai_enabled AND ai_context_allowed FROM tg_connect.queue
    WHERE uid=$1 AND joined>now()-interval '30 minutes'`, uid);
  if (!enabled) return false;
  if (!publicText(text, 500)) {
    await reply("Send up to 500 characters without links or contact details.");
    return true;
  }
  const [turn] = await db.rows(`UPDATE tg_connect.queue SET ai_turns=ai_turns+1,ai_last_turn=now()
    WHERE uid=$1 AND ai_enabled AND ai_context_allowed AND joined>now()-interval '30 minutes' AND ai_turns<12
    AND (ai_last_turn IS NULL OR ai_last_turn<now()-interval '3 seconds')
    RETURNING ai_last_turn::text AS stamp,
      CASE WHEN ai_context_expires>now() THEN ai_context END AS context`, uid);
  if (!turn) {
    await reply("Give it a moment. Waiting chat is limited to 12 replies per search.");
    return true;
  }
  let answer;
  let deadline;
  const context = turn.context ?? [];
  const current = { role: "user", content: text };
  try {
    const result = await Promise.race([
      ai.run(MODEL, {
        messages: [{ role: "system", content: STYLE }, ...context, current],
        max_tokens: 85,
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
  const usable = answer && publicText(answer, 400);
  const nextContext = usable ? JSON.stringify([...context, current, { role: "assistant", content: answer }].slice(-4)) : null;
  if (await db.value(`UPDATE tg_connect.queue
    SET ai_context=COALESCE($3::jsonb,ai_context),
        ai_context_expires=CASE WHEN $3::jsonb IS NULL THEN ai_context_expires ELSE now()+interval '5 minutes' END
    WHERE uid=$1 AND ai_last_turn=$2 AND ai_enabled AND ai_context_allowed AND joined>now()-interval '30 minutes'
    RETURNING TRUE`, uid, turn.stamp, nextContext)) {
    await reply(usable ? answer : "That reply didn’t go through. You’re still in the search for a real person.");
  }
  return true;
}
