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
    async run(model, { messages }) {
      assert.deepEqual(messages.slice(1, -1), context);
      assert.equal(messages.at(-1).content, "cute naam hai waise");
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
