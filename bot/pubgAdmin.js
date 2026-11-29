import bot from "./botConfig.js";
import PUBG from "../models/pubg.js";

const ACTIONS = {
  complete: {
    status: "completed",
    label: "✅ Bajarildi",
  },
  cancel: {
    status: "cancelled",
    label: "❌ Bekor qilindi",
  },
};

let initialized = false;

const getAdminIds = () =>
  new Set(
    String(process.env.ADMIN_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );

const answerCallback = async (queryId, options) => {
  try {
    await bot.answerCallbackQuery(queryId, options);
  } catch (error) {
    console.error("PUBG callback javobida xatolik:", error.message);
  }
};

const escapeHtml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const updateOrderMessage = async (query, order) => {
  const action = Object.values(ACTIONS).find(
    (item) => item.status === order.admin_status,
  );
  if (!action || !query.message) return;

  const originalText = query.message.text || "PUBG buyurtmasi";
  const orderText = originalText.replace(
    /\n?(?:⏳ Admin holati: Kutilmoqda|✅ Bajarildi|❌ Bekor qilindi)(?:\n👮 Admin ID: \d+)?\s*$/u,
    "",
  );
  const updatedText = `${orderText}\n${action.label}\n👮 Admin ID: ${order.admin_id}`;

  try {
    await bot.editMessageText(updatedText, {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    if (error.message?.includes("message is not modified")) return;
    console.error("PUBG order xabarini yangilashda xatolik:", error.message);
    await answerCallback(query.id, {
      text: "Qaror saqlandi, lekin xabar yangilanmadi. Tugmani qayta bosing.",
      show_alert: true,
    });
  }
};

export async function sendPubgOrderToAdmins(order, options = {}) {
  const quantity = options.quantity ?? order.amount;
  const source = options.source ?? order.from;
  const playerName = options.playerName || order.player_name || "Noma'lum";

  const message = [
    `🆔 Player ID: <code>${escapeHtml(order.player_id)}</code>`,
    `👤 Nickname: ${escapeHtml(playerName)}`,
    `🪙 Miqdori: ${escapeHtml(quantity)} UC`,
    `💰 Manba: ${escapeHtml(source)}`,
    `📅 Sana: ${escapeHtml(order.createdAt.toLocaleString())}`,
    "⏳ Admin holati: Kutilmoqda",
  ].join("\n");

  const sentMessage = await bot.sendMessage(
    process.env.TG_GROUP_ID_PUBG,
    message,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ Bajarildi",
              callback_data: `pubg:complete:${order._id}`,
            },
            {
              text: "❌ Bekor qilindi",
              callback_data: `pubg:cancel:${order._id}`,
            },
          ],
        ],
      },
    },
  );

  await PUBG.findByIdAndUpdate(order._id, {
    telegram_chat_id: String(sentMessage.chat.id),
    telegram_message_id: sentMessage.message_id,
  });
}

export function initPubgAdminBot() {
  if (initialized) return;
  initialized = true;

  console.info("PUBG admin bot: callback handler tayyor", {
    admin_count: getAdminIds().size,
  });
  if (getAdminIds().size === 0) {
    console.warn("PUBG admin bot: ADMIN_IDS bo‘sh, tugmalar uchun admin ID kiriting");
  }

  bot.on("callback_query", async (query) => {
    const match = query.data?.match(/^pubg:(complete|cancel):([a-f\d]{24})$/i);
    console.info("PUBG admin bot: tugma bosildi", {
      admin_id: query.from.id,
      chat_id: query.message?.chat.id,
      message_id: query.message?.message_id,
      supported: Boolean(match),
    });
    if (!match) {
      console.warn("PUBG admin bot: callback formati qo‘llab-quvvatlanmaydi");
      await answerCallback(query.id, {
        text: "Bu tugma formati qo‘llab-quvvatlanmaydi. Adminga murojaat qiling.",
        show_alert: true,
      });
      return;
    }

    const adminId = String(query.from.id);
    if (!getAdminIds().has(adminId)) {
      console.warn("PUBG admin bot: ADMIN_IDS ichida ruxsat topilmadi", {
        admin_id: adminId,
      });
      await answerCallback(query.id, {
        text: "Sizda bu amal uchun ruxsat yo‘q",
        show_alert: true,
      });
      return;
    }

    const [, actionName, orderId] = match;
    const action = ACTIONS[actionName.toLowerCase()];
    const actionTime = new Date();

    try {
      const order = await PUBG.findOneAndUpdate(
        {
          _id: orderId,
          $or: [
            { admin_status: "pending" },
            { admin_status: { $exists: false } },
            { admin_status: null },
          ],
        },
        {
          $set: {
            admin_status: action.status,
            admin_id: adminId,
            admin_action_at: actionTime,
          },
        },
        { new: true },
      );

      if (!order) {
        const existingOrder = await PUBG.findById(orderId).lean();
        console.info("PUBG admin bot: order yangilanmadi", {
          order_id: orderId,
          admin_status: existingOrder?.admin_status,
          found: Boolean(existingOrder),
        });
        const decidedBy = existingOrder?.admin_id
          ? ` Admin ID: ${existingOrder.admin_id}`
          : "";

        await answerCallback(query.id, {
          text: existingOrder
            ? `Bu buyurtma avval hal qilingan.${decidedBy}`
            : "Buyurtma topilmadi",
          show_alert: true,
        });
        if (existingOrder) await updateOrderMessage(query, existingOrder);
        return;
      }

      console.info("PUBG admin bot: qaror saqlandi", {
        order_id: orderId,
        admin_id: adminId,
        admin_status: order.admin_status,
      });
      await answerCallback(query.id, {
        text: action.label,
        show_alert: false,
      });

      await updateOrderMessage(query, order);
    } catch (error) {
      console.error("PUBG admin qarorida xatolik:", error);
      await answerCallback(query.id, {
        text: "Tizim xatosi yuz berdi",
        show_alert: true,
      });
    }
  });

  bot.on("polling_error", (error) => {
    console.error("Telegram polling xatoligi:", error.message);
    if (error.response?.body?.error_code === 409) {
      console.error(
        "Telegram 409: shu bot tokeni bilan boshqa polling jarayoni yoki webhook ishlayapti. VPSda bitta bot jarayonini qoldiring.",
      );
    }
  });

  if (!bot.isPolling()) {
    bot.startPolling()
      .then(() => console.info("PUBG admin bot: Telegram polling ishga tushdi"))
      .catch((error) => {
        console.error("Telegram polling ishga tushmadi:", error.message);
      });
  }
}
