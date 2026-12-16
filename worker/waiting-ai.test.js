import assert from "node:assert/strict";
import test from "node:test";
import { waitingReply } from "./waiting-ai.js";

test("recent exchanges resolve follow-ups and stay capped at two exchanges", async () => {
  let context = [
    { role: "user", content: "hey cutie" },
    { role: "assistant", content: "Starting strong, huh? 😄" },
    { role: "user", content: "tumhara naam?" },
    { role: "assistant", content: "HushPair. Tum kya naam doge mujhe?" },
  ];
  const replies = [];
  const db = {
    rows: async () => [{ stamp: "test-turn", context }],
    async value(sql, uid, stamp, payload) {
      if (sql.startsWith("UPDATE")) {
        assert.equal(stamp, "test-turn");
        context = JSON.parse(payload);
      }
      return true;
    },
  };
  const ai = {
    async run(model, { messages, max_tokens }) {
      assert.equal(messages.length, 2);
      if (max_tokens === 12) {
        assert.equal(messages[1].content, "cute naam hai waise");
        return { response: "hi-Latn" };
      }
      assert.match(messages[0].content, /Language of latest_message: Roman Hinglish/);
      assert.deepEqual(JSON.parse(messages.at(-1).content), {
        prior_context: context, latest_message: "cute naam hai waise",
      });
      return { response: "Cute tumhari opening line thi 😄" };
    },
  };

  await waitingReply({
    db, ai, uid: 1, text: "cute naam hai waise", publicText: () => true,
    reply: async (text) => replies.push(text),
  });

  assert.deepEqual(replies, ["Cute tumhari opening line thi 😄"]);
  assert.equal(context.length, 4);
  assert.equal(context[0].content, "tumhara naam?");
  assert.equal(context.at(-1).content, replies[0]);
});

test("a real match during inference prevents an AI reply or context write", async () => {
  const db = {
    rows: async () => [{ stamp: "test-turn", context: null }],
    value: async (sql) => !sql.startsWith("UPDATE"),
  };
  const handled = await waitingReply({
    db, ai: { run: async () => ({ response: "Hey!" }) }, uid: 1, text: "hey",
    publicText: () => true, reply: async () => assert.fail("Late AI reply"),
  });
  assert.equal(handled, true);
});

test("clear English switches win over earlier Hinglish without losing the prior facts", async () => {
  const context = [
    { role: "user", content: "meri billi ka naam Coco hai" },
    { role: "assistant", content: "Coco naam toh cute hai!" },
  ];
  const text = "Do you remember what I named my cat?";
  const replies = [];
  const db = { rows: async () => [{ stamp: "turn", context }], value: async () => true };
  const ai = { async run(model, { messages, max_tokens }) {
    assert.notEqual(max_tokens, 12);
    assert.match(messages[0].content, /Reply only in English/);
    assert.deepEqual(JSON.parse(messages[1].content), { prior_context: context, latest_message: text });
    return { response: "Of course. You named your cat Coco!" };
  } };
  await waitingReply({ db, ai, uid: 1, text, publicText: () => true, reply: async (answer) => replies.push(answer) });
  assert.deepEqual(replies, ["Of course. You named your cat Coco!"]);
});
