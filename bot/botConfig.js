import TelegramBot from "node-telegram-bot-api";

export const bot = new TelegramBot(process.env.BOT_TOKEN_2, {
  polling: {
    autoStart: false,
    params: {
      allowed_updates: ["callback_query"],
    },
  },
});

export default bot;
