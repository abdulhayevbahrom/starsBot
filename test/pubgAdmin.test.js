import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Load the production modules with isolated Telegram/MongoDB substitutes.
async function loadModule(path, dependencies, env = {}, logger = console) {
  const context = vm.createContext({ process: { env }, console: logger });
  const module = new vm.SourceTextModule(
    await readFile(new URL(path, import.meta.url), "utf8"),
    { context },
  );
  await module.link((specifier) => {
    assert.ok(specifier in dependencies, `Unexpected import: ${specifier}`);
    const exports = dependencies[specifier];
    return new vm.SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) {
          this.setExport(name, value);
        }
      },
      { context },
    );
  });
  await module.evaluate();
  return module.namespace;
}

test("polling explicitly receives button callbacks without starting before MongoDB", async () => {
  class TelegramBot {
    constructor(token, options) {
      this.options = options;
    }
  }
  const { bot } = await loadModule("../bot/botConfig.js", {
    "node-telegram-bot-api": { default: TelegramBot },
  });
  assert.equal(bot.options.polling.autoStart, false);
  assert.ok(bot.options.polling.params.allowed_updates.includes("callback_query"));
});

test("MongoDB connection finishes before the admin bot starts", async () => {
  const events = [];
  const { default: connectDB } = await loadModule("../config/config.js", {
    "dotenv/config": {},
    mongoose: {
      default: {
        connect: async () => {
          await Promise.resolve();
          events.push("connected");
        },
      },
    },
    "../bot/pubgAdmin.js": {
      initPubgAdminBot: () => events.push("bot started"),
    },
  });
  await connectDB();
  assert.deepEqual(events, ["connected", "bot started"]);
});

function matches(document, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some((branch) => matches(document, branch));
    if (value && typeof value === "object" && "$exists" in value) {
      return Object.hasOwn(document, key) === value.$exists;
    }
    return document[key] === value || (value === null && document[key] == null);
  });
}

async function setup(options = {}) {
  const bot = new EventEmitter();
  const answers = [];
  const edits = [];
  const updates = [];
  const logs = [];
  const logger = Object.fromEntries(["info", "warn", "error"].map(
    (level) => [level, (...args) => logs.push({ level, args })],
  ));
  const order = { _id: "507f1f77bcf86cd799439011", admin_status: "pending" };
  if (Object.hasOwn(options, "adminStatus")) {
    if (options.adminStatus === undefined) delete order.admin_status;
    else order.admin_status = options.adminStatus;
  }
  let pollingStarts = 0;
  let editFailures = options.editFailures || 0;
  bot.isPolling = () => pollingStarts > 0;
  bot.startPolling = async () => { pollingStarts += 1; };
  bot.answerCallbackQuery = async (...args) => { answers.push(args); };
  bot.editMessageText = async (...args) => {
    if (editFailures > 0) {
      editFailures -= 1;
      throw new Error("Temporary Telegram failure");
    }
    edits.push(args);
  };
  const PUBG = {
    findOneAndUpdate: async (filter, update) => {
      updates.push({ filter, update });
      if (!matches(order, filter)) return null;
      Object.assign(order, update.$set);
      return { ...order };
    },
    findById: () => ({ lean: async () => ({ ...order }) }),
  };
  const { initPubgAdminBot } = await loadModule("../bot/pubgAdmin.js", {
    "./botConfig.js": { default: bot },
    "../models/pubg.js": { default: PUBG },
  }, { ADMIN_IDS: "123, 456" }, logger);
  initPubgAdminBot();
  const click = (action, adminId = 123) => bot.listeners("callback_query")[0]({
    id: "callback-id",
    data: `pubg:${action}:${order._id}`,
    from: { id: adminId },
    message: {
      text: "🆔 Player ID: 512345678\n⏳ Admin holati: Kutilmoqda",
      chat: { id: -100123 },
      message_id: 42,
    },
  });
  return {
    bot, answers, edits, updates, logs, order, click, initPubgAdminBot,
    pollingStarts: () => pollingStarts,
  };
}

test("initialization registers callbacks and starts polling only once", async () => {
  const app = await setup();
  app.initPubgAdminBot();
  assert.equal(app.bot.listenerCount("callback_query"), 1);
  assert.equal(app.pollingStarts(), 1);
  assert.ok(app.logs.some(({ args }) => args[0].includes("callback handler tayyor")));
  assert.ok(app.logs.some(({ args }) => args[0].includes("polling ishga tushdi")));
});

for (const [action, status, label] of [
  ["complete", "completed", "✅ Bajarildi"],
  ["cancel", "cancelled", "❌ Bekor qilindi"],
]) {
  test(`${action} saves the decision and removes the group buttons`, async () => {
    const app = await setup();
    await app.click(action);
    assert.equal(app.order.admin_status, status);
    assert.equal(app.order.admin_id, "123");
    assert.ok(app.order.admin_action_at);
    assert.equal(app.updates[0].filter._id, "507f1f77bcf86cd799439011");
    assert.equal(app.answers[0][1].text, label);
    assert.equal(app.edits[0][0], `🆔 Player ID: 512345678\n${label}\n👮 Admin ID: 123`);
    assert.equal(app.edits[0][1].chat_id, -100123);
    assert.equal(app.edits[0][1].message_id, 42);
    assert.equal(app.edits[0][1].reply_markup.inline_keyboard.length, 0);
    assert.ok(app.logs.some(({ args }) => args[0].includes("tugma bosildi")));
    assert.ok(app.logs.some(({ args }) => args[0].includes("qaror saqlandi")));
  });
}

test("unauthorized users cannot change an order", async () => {
  const app = await setup();
  await app.click("complete", 999);
  assert.equal(app.updates.length, 0);
  assert.equal(app.edits.length, 0);
  assert.equal(app.answers[0][1].show_alert, true);
  assert.match(app.answers[0][1].text, /ruxsat/);
  assert.ok(app.logs.some(({ level, args }) => level === "warn" && args[1]?.admin_id === "999"));
});

test("unsupported callbacks are logged and answered without changing orders", async () => {
  const app = await setup();
  await app.click("old_action");
  assert.equal(app.updates.length, 0);
  assert.match(app.answers[0][1].text, /qo‘llab-quvvatlanmaydi/);
  assert.ok(app.logs.some(({ level }) => level === "warn"));
});

test("polling conflicts explain duplicate bot processes in the log", async () => {
  const app = await setup();
  app.bot.emit("polling_error", {
    message: "409 Conflict",
    response: { body: { error_code: 409 } },
  });
  assert.ok(app.logs.some(({ level, args }) => level === "error" && args[0].includes("bitta bot jarayonini")));
});

test("a second admin cannot overwrite an existing decision", async () => {
  const app = await setup();
  await app.click("complete");
  await app.click("cancel", 456);
  assert.equal(app.order.admin_status, "completed");
  assert.equal(app.order.admin_id, "123");
  assert.equal(app.edits.length, 2);
  assert.match(app.edits[1][0], /✅ Bajarildi\n👮 Admin ID: 123$/);
  assert.match(app.answers[1][1].text, /avval hal qilingan/);
});

for (const adminStatus of [undefined, null]) {
  test(`legacy order with ${adminStatus} admin status can be completed`, async () => {
    const app = await setup({ adminStatus });
    await app.click("complete");
    assert.equal(app.order.admin_status, "completed");
    assert.equal(app.edits.length, 1);
  });
}

test("retry repairs the Telegram message without changing the saved decision", async () => {
  const app = await setup({ editFailures: 1 });
  await app.click("complete");
  assert.equal(app.order.admin_status, "completed");
  assert.equal(app.edits.length, 0);
  assert.match(app.answers.at(-1)[1].text, /Qaror saqlandi/);
  await app.click("cancel", 456);
  assert.equal(app.order.admin_status, "completed");
  assert.equal(app.order.admin_id, "123");
  assert.equal(app.edits.length, 1);
  assert.match(app.edits[0][0], /✅ Bajarildi/);
});
