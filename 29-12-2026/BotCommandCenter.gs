// ==========================================
// File: BotCommandCenter.gs (Production Ready)
// ระบบ Telegram Bot Command Center สำหรับ BTT Field Tool
// ==========================================

function tgToken_() {
  return (
    PropertiesService.getScriptProperties().getProperty("TELEGRAM_TOKEN") ||
    CONFIG.TELEGRAM_TOKEN ||
    ""
  ).trim();
}

function isTelegramChatAllowed_(chatId) {
  const idStr = String(chatId || "").trim();
  if (!idStr) return false;

  const propAllowed = PropertiesService.getScriptProperties().getProperty(
    "TELEGRAM_ALLOWED_CHATS",
  );
  let list = [];
  if (propAllowed) {
    list = propAllowed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (
    CONFIG.TELEGRAM_ALLOWED_CHATS &&
    Array.isArray(CONFIG.TELEGRAM_ALLOWED_CHATS)
  ) {
    list = CONFIG.TELEGRAM_ALLOWED_CHATS.map((s) => String(s).trim());
  }

  if (CONFIG.TELEGRAM_CHAT_ID) {
    const mainId = String(CONFIG.TELEGRAM_CHAT_ID).trim();
    if (list.indexOf(mainId) < 0) list.push(mainId);
  }
  if (CONFIG.TELEGRAM_ADMIN_CHAT_ID) {
    const adminId = String(CONFIG.TELEGRAM_ADMIN_CHAT_ID).trim();
    if (list.indexOf(adminId) < 0) list.push(adminId);
  }

  return list.indexOf(idStr) >= 0;
}

/**
 * รับคำสั่ง Webhook POST จาก Telegram Bot (ตรวจสอบ Secret + Chat Whitelist)
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return HtmlService.createHtmlOutput("OK");
    }

    // 0. รับ Webhook จาก LINE (ผ่าน Cloudflare Worker: ?src=line&key=...)
    // วางก่อนตรวจ TELEGRAM_WEBHOOK_SECRET เพื่อไม่ให้คำขอจาก LINE ถูกบล็อก
    // (การตรวจ key ด้วย LINE_RELAY_SECRET ทำอยู่ภายใน handleLineWebhook_)
    if (e.parameter && e.parameter.src === "line") {
      if (typeof handleLineWebhook_ === "function") {
        handleLineWebhook_(e);
      } else {
        console.warn(
          "LINE webhook received, but handleLineWebhook_ is missing (check LineNotify.gs)",
        );
      }
      return ContentService.createTextOutput("OK");
    }

    // ตรวจสอบ Secret Token ใน Query String (?secret=...) หากมีการตั้งค่าไว้
    const expectedSecret = PropertiesService.getScriptProperties().getProperty(
      "TELEGRAM_WEBHOOK_SECRET",
    );
    if (expectedSecret) {
      const incomingSecret = (e.parameter && e.parameter.secret) || "";
      if (incomingSecret !== expectedSecret) {
        console.warn("Unauthorized Telegram Webhook attempt (Invalid Secret)");
        return HtmlService.createHtmlOutput("OK");
      }
    }

    const contents = JSON.parse(e.postData.contents);

    // 1. รับข้อความปกติ (Message / Command)
    if (contents.message) {
      const chatId = contents.message.chat && contents.message.chat.id;
      if (!isTelegramChatAllowed_(chatId)) {
        sendTelegramMessage_(
          chatId,
          "⛔ <b>ไม่มีสิทธิ์เข้าถึงระบบ</b>\nChat ID ของคุณ: <code>" +
            escapeHtml_(chatId) +
            "</code>\nกรุณาแจ้งผู้ดูแลระบบเพื่อเพิ่มสิทธิ์การใช้งาน",
        );
        return HtmlService.createHtmlOutput("OK");
      }
      processIncomingMessage_(contents.message);
    }
    // 2. รับการกดปุ่ม Interactive (Callback Query)
    else if (contents.callback_query) {
      const chatId =
        contents.callback_query.message &&
        contents.callback_query.message.chat &&
        contents.callback_query.message.chat.id;
      if (!isTelegramChatAllowed_(chatId)) {
        answerCallbackQuery_(
          contents.callback_query.id,
          "ไม่มีสิทธิ์ใช้งานระบบ",
        );
        return HtmlService.createHtmlOutput("OK");
      }
      processCallbackQuery_(contents.callback_query);
    }
  } catch (err) {
    console.error("Error in doPost Webhook: " + err.toString());
  }
  return HtmlService.createHtmlOutput("OK");
}

/**
 * ประมวลผลคำสั่งข้อความที่เข้ามา
 */
function processIncomingMessage_(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  const userName =
    (msg.from && (msg.from.first_name || msg.from.username)) || "Engineer";

  if (!text) return;

  // ตัด @BotUsername กรณีสั่งงานในกลุ่ม เช่น /menu@BTTBot
  const cleanCmd = text.replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+/, "$1");

  if (
    cleanCmd === "/start" ||
    cleanCmd === "/menu" ||
    cleanCmd.toLowerCase() === "menu" ||
    cleanCmd === "เมนู"
  ) {
    sendMainMenu_(chatId, userName);
  } else if (
    cleanCmd === "/summary" ||
    cleanCmd === "📊 สรุปภาพรวมคลัง" ||
    cleanCmd === "สรุป"
  ) {
    sendSummaryReport_(chatId);
  } else if (
    cleanCmd === "/borrowed" ||
    cleanCmd === "📦 อุปกรณ์ที่ถูกยืม" ||
    cleanCmd === "ยืม"
  ) {
    sendBorrowedList_(chatId);
  } else if (
    cleanCmd === "/overdue" ||
    cleanCmd === "⚠️ รายการยืมค้างนาน" ||
    cleanCmd === "ค้างนาน"
  ) {
    sendOverdueReport_(chatId);
  } else if (
    cleanCmd === "/lowstock" ||
    cleanCmd === "🛒 ของใกล้หมด/ต้องสั่งซื้อ" ||
    cleanCmd === "ซื้อเพิ่ม"
  ) {
    sendLowStockReport_(chatId);
  } else if (/^(\/find|ค้นหา)\s+/i.test(cleanCmd)) {
    const query = cleanCmd.replace(/^(\/find|ค้นหา)\s+/i, "").trim();
    searchAssetsBot_(chatId, query);
  } else if (/^(\/item|รหัส)\s+/i.test(cleanCmd)) {
    const code = cleanCmd.replace(/^(\/item|รหัส)\s+/i, "").trim();
    sendItemDetailsBot_(chatId, code);
  } else if (/^(\/box|กล่อง)\s+/i.test(cleanCmd)) {
    sendBoxBot_(chatId, cleanCmd.replace(/^(\/box|กล่อง)\s+/i, "").trim());
  } else {
    // ส่งให้ AI ประมวลผลคำถามภาษาธรรมชาติ (Natural Language Query)
    answerWithAI_(chatId, text, userName);
  }
}

/**
 * ประมวลผลการกดปุ่ม (Inline Keyboard Callbacks)
 */
function processCallbackQuery_(cb) {
  const callbackId = cb.id;
  const chatId = cb.message.chat.id;
  const data = cb.data;

  answerCallbackQuery_(callbackId, "กำลังประมวลผล...");

  if (data === "cmd_summary") {
    sendSummaryReport_(chatId);
  } else if (data === "cmd_borrowed") {
    sendBorrowedList_(chatId);
  } else if (data === "cmd_overdue") {
    sendOverdueReport_(chatId);
  } else if (data === "cmd_lowstock") {
    sendLowStockReport_(chatId);
  } else if (data.startsWith("view_")) {
    const code = data.replace("view_", "");
    sendItemDetailsBot_(chatId, code);
  } else if (data === "cmd_menu") {
    sendMainMenu_(chatId, (cb.from && cb.from.first_name) || "Engineer");
  }
}

// ==========================================
// 🚀 COMMAND CENTER FUNCTIONS & REPORTS
// ==========================================

function buildAssetNameMap_(assets) {
  const C = CONFIG.COL;
  const map = {};
  (assets || []).forEach((r) => {
    const id = String(r[C.ID] || "").trim();
    if (id) map[id] = String(r[C.NAME] || "").trim();
  });
  return map;
}

function sendMainMenu_(chatId, userName) {
  const menuText =
    "⚡ <b>BTT ENGINEER BOT - Command Center</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "สวัสดีครับคุณ <b>" +
    escapeHtml_(userName) +
    "</b> 👋\n" +
    "ระบบจัดการเครื่องมืออัจฉริยะ พร้อมปฏิบัติการ!\n\n" +
    "💡 <i>พิมพ์ค้นหาอุปกรณ์ได้ทันที เช่น: <code>ค้นหา สว่าน</code> หรือ <code>/find BTT-TO014</code></i>";

  const keyboard = {
    inline_keyboard: [
      [
        { text: "📊 สรุปภาพรวมคลัง", callback_data: "cmd_summary" },
        { text: "📦 อุปกรณ์ที่ถูกยืม", callback_data: "cmd_borrowed" },
      ],
      [
        { text: "⚠️ รายการยืมค้างนาน", callback_data: "cmd_overdue" },
        { text: "🛒 สต็อกต่ำ/ต้องสั่งซื้อ", callback_data: "cmd_lowstock" },
      ],
      [{ text: "🌐 เปิดหน้าเว็บ BTT Field Tool", url: appUrl_() }],
    ],
  };

  sendTelegramMessage_(chatId, menuText, keyboard);
}

function sendSummaryReport_(chatId) {
  const data = baseData_();
  const summary = data.summary;

  let msg =
    "📊 <b>สรุปภาพรวมคลังเครื่องมือ BTT</b>\n" +
    "📅 ข้อมูล ณ วันที่: " +
    formatThaiDateTime_(new Date()) +
    "\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "🔹 อุปกรณ์ทั้งหมด: <b>" +
    summary.total +
    "</b> รายการ\n" +
    "🟢 พร้อมใช้งาน: <b>" +
    summary.available +
    "</b> รายการ\n" +
    "🟡 กำลังถูกยืม: <b>" +
    summary.borrowed +
    "</b> รายการ\n" +
    "🔴 ไม่พร้อมใช้งาน/ชำรุด: <b>" +
    summary.unavailable +
    "</b> รายการ\n" +
    "⚠️ สต็อกต่ำกว่า Min: <b>" +
    summary.lowStockCount +
    "</b> รายการ\n";

  if (
    summary.unavailableDetail &&
    Object.keys(summary.unavailableDetail).length > 0
  ) {
    msg += "\n<b>🛠️ รายละเอียดไม่พร้อมใช้งาน:</b>\n";
    for (let k in summary.unavailableDetail) {
      msg +=
        "  • " +
        escapeHtml_(k) +
        ": " +
        summary.unavailableDetail[k] +
        " รายการ\n";
    }
  }

  const keyboard = {
    inline_keyboard: [
      [
        { text: "📦 ดูรายการที่ถูกยืม", callback_data: "cmd_borrowed" },
        { text: "🛒 ดูรายการต้องซื้อ", callback_data: "cmd_lowstock" },
      ],
      [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
    ],
  };

  sendTelegramMessage_(chatId, msg, keyboard);
}

function sendBorrowedList_(chatId) {
  const data = baseData_();
  const activeBorrows = data.borrows.filter((r) => r[8] === "กำลังยืม");
  const nameMap = buildAssetNameMap_(data.assets);

  if (activeBorrows.length === 0) {
    sendTelegramMessage_(chatId, "🟢 <b>ขณะนี้ไม่มีอุปกรณ์ค้างยืมในระบบ</b>", {
      inline_keyboard: [
        [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
      ],
    });
    return;
  }

  let lostCnt = 0;
  let leftCnt = 0;
  let legacyMissCnt = 0;
  const modeRank = (r) => {
    const m = String(r[15] || "").trim();
    if (!r[14]) return 3;
    if (m === "สงสัยสูญหาย") return 0;
    if (m === "ค้างคืนจากกล่อง") return 1;
    if (m === "ลืมไว้หน้างาน") return 2;
    return 3;
  };

  activeBorrows.forEach((r) => {
    if (!r[14]) return;
    const m = String(r[15] || "").trim();
    if (m === "สงสัยสูญหาย") lostCnt++;
    else if (m === "ลืมไว้หน้างาน") leftCnt++;
    else if (m === "ค้างคืนจากกล่อง") legacyMissCnt++;
  });

  // เรียงรายการที่สงสัยสูญหาย / ค้างคืน / ลืมหน้างาน ขึ้นมาด้านบนสุด
  activeBorrows.sort((a, b) => modeRank(a) - modeRank(b));

  const flagParts = [];
  if (lostCnt) flagParts.push("🚨 สงสัยสูญหาย " + lostCnt);
  if (leftCnt) flagParts.push("📍 ลืมไว้หน้างาน " + leftCnt);
  if (legacyMissCnt) flagParts.push("⚠️ ค้างคืนจากกล่อง " + legacyMissCnt);

  let msg =
    "📦 <b>รายการอุปกรณ์ที่กำลังถูกยืม (" +
    activeBorrows.length +
    " รายการ)</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n";
  if (flagParts.length) {
    msg += flagParts.join(" · ") + "\n";
  }
  msg += "\n";

  let shown = 0;
  for (let idx = 0; idx < activeBorrows.length && idx < 15; idx++) {
    const r = activeBorrows[idx];
    const code = String(r[1] || "").trim();
    const itemName = nameMap[code] || "";
    const qty = Number(r[3]) || 1;
    const mode = String(r[15] || "").trim() || (r[14] ? "ยกกล่อง" : "เดี่ยว");
    const isLost = !!r[14] && mode === "สงสัยสูญหาย";
    const isLeft = !!r[14] && mode === "ลืมไว้หน้างาน";
    const isLegacyMissing = !!r[14] && mode === "ค้างคืนจากกล่อง";
    const isFlagged = isLost || isLeft || isLegacyMissing;

    const itemIcon = isLost || isLegacyMissing ? "🚨 " : isLeft ? "📍 " : "";
    const modeIcon = isLost
      ? "🚨 "
      : isLeft
        ? "📍 "
        : isLegacyMissing
          ? "⚠️ "
          : "";
    const place = String(r[7] || "-").replace(/^'/, "");

    let block =
      idx +
      1 +
      ". " +
      itemIcon +
      "<b>" +
      escapeHtml_(code) +
      "</b>" +
      (itemName ? " - " + escapeHtml_(itemName) : "") +
      (qty > 1 ? " × <b>" + qty + "</b>" : "") +
      "\n" +
      "   👤 ผู้เบิก: <b>" +
      escapeHtml_(r[6] || "-") +
      "</b> | 🏢 โครงการ: " +
      escapeHtml_(r[2] || "-") +
      "\n" +
      (isFlagged ? "   🗺️ หน้างาน: " + escapeHtml_(place) + "\n" : "") +
      "   📅 วันที่เบิก: " +
      escapeHtml_(r[4] || "-") +
      "\n";
    if (r[14]) {
      block +=
        "   📦 กล่อง: <b>" +
        escapeHtml_(r[14]) +
        "</b> (" +
        modeIcon +
        escapeHtml_(mode) +
        ")\n";
    }
    block += "\n";

    if (msg.length + block.length > 3900 && shown > 0) break;
    msg += block;
    shown++;
  }

  if (activeBorrows.length > shown) {
    msg += "<i>...และอีก " + (activeBorrows.length - shown) + " รายการ</i>\n";
  }

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: "⚠️ ดูรายการยืมค้างนานเกิน 7 วัน",
          callback_data: "cmd_overdue",
        },
      ],
      [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
    ],
  };

  sendTelegramMessage_(chatId, msg, keyboard);
}

function sendOverdueReport_(chatId) {
  const data = baseData_();
  const activeBorrows = data.borrows.filter((r) => r[8] === "กำลังยืม");
  const nameMap = buildAssetNameMap_(data.assets);
  const limitDays = CONFIG.AI_COMMAND_CENTER.OVERDUE_DAYS_ALERT || 7;
  const now = new Date().getTime();

  const overdueList = [];
  activeBorrows.forEach((r) => {
    const d = aiParseDate_(r[4]);
    if (d) {
      const days = Math.floor((now - d.getTime()) / 86400000);
      if (days >= limitDays) {
        overdueList.push({ row: r, days: days });
      }
    }
  });

  if (overdueList.length === 0) {
    sendTelegramMessage_(
      chatId,
      "✅ <b>ไม่มีรายการยืมค้างเกิน " + limitDays + " วัน</b>",
      {
        inline_keyboard: [
          [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
        ],
      },
    );
    return;
  }

  overdueList.sort((a, b) => b.days - a.days);

  let msg =
    "🚨 <b>เตือน! รายการยืมค้างนานเกิน " +
    limitDays +
    " วัน (" +
    overdueList.length +
    " รายการ)</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n\n";

  overdueList.slice(0, 15).forEach((item, idx) => {
    const r = item.row;
    const code = String(r[1] || "").trim();
    const itemName = nameMap[code] || "";
    msg +=
      idx +
      1 +
      ". 🔴 <b>" +
      escapeHtml_(code) +
      "</b>" +
      (itemName ? " (" + escapeHtml_(itemName) + ")" : "") +
      " — <b>ค้าง " +
      item.days +
      " วัน</b>\n";
    msg +=
      "   👤 ผู้เบิก: <b>" +
      escapeHtml_(r[6]) +
      "</b>\n   📍 สถานที่นำไปใช้: " +
      escapeHtml_(r[7]) +
      "\n\n";
  });

  if (overdueList.length > 15) {
    msg += "<i>...และอีก " + (overdueList.length - 15) + " รายการ</i>\n";
  }

  const keyboard = {
    inline_keyboard: [[{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }]],
  };

  sendTelegramMessage_(chatId, msg, keyboard);
}

function sendLowStockReport_(chatId) {
  const C = CONFIG.COL;
  const data = baseData_();
  const lowItems = data.assets.filter(
    (r) =>
      r[C.NEEDBUY] === "ต้องซื้อเพิ่ม" || Number(r[C.TOTAL]) < Number(r[C.MIN]),
  );

  if (lowItems.length === 0) {
    sendTelegramMessage_(
      chatId,
      "✅ <b>สต็อกอุปกรณ์อยู่ในระดับปกติทุกรายการ</b>",
      {
        inline_keyboard: [
          [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
        ],
      },
    );
    return;
  }

  let msg =
    "🛒 <b>รายการสต็อกต่ำกว่า Min / ต้องสั่งซื้อ (" +
    lowItems.length +
    " รายการ)</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n\n";

  lowItems.slice(0, 15).forEach((r, idx) => {
    msg +=
      idx +
      1 +
      ". <b>" +
      escapeHtml_(r[C.ID]) +
      "</b> - " +
      escapeHtml_(r[C.NAME]) +
      "\n";
    msg +=
      "   📉 คงเหลือ: <b>" +
      r[C.TOTAL] +
      "</b> (Min: " +
      r[C.MIN] +
      ") | หมวด: " +
      escapeHtml_(r[C.CAT]) +
      "\n\n";
  });

  if (lowItems.length > 15) {
    msg += "<i>...และอีก " + (lowItems.length - 15) + " รายการ</i>\n";
  }

  const keyboard = {
    inline_keyboard: [[{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }]],
  };

  sendTelegramMessage_(chatId, msg, keyboard);
}

function searchAssetsBot_(chatId, query) {
  const C = CONFIG.COL;
  const data = baseData_();
  const q = aiNorm_(query);

  const hits = data.assets
    .filter((r) => {
      return (
        aiNorm_(r[C.ID]).includes(q) ||
        aiNorm_(r[C.NAME]).includes(q) ||
        aiNorm_(r[C.CAT]).includes(q) ||
        aiNorm_(r[C.BOX]).includes(q)
      );
    })
    .slice(0, 6);

  if (hits.length === 0) {
    sendTelegramMessage_(
      chatId,
      "🔍 ไม่พบอุปกรณ์ที่ตรงกับคำค้น: <b>" + escapeHtml_(query) + "</b>",
      {
        inline_keyboard: [
          [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
        ],
      },
    );
    return;
  }

  let msg =
    "🔍 <b>ผลการค้นหา: " +
    escapeHtml_(query) +
    " (" +
    hits.length +
    " รายการ)</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n\n";
  const buttons = [];

  hits.forEach((r) => {
    const statusIcon = r[C.STATUS] === "พร้อมใช้งาน" ? "🟢" : "🔴";
    msg +=
      statusIcon +
      " <b>" +
      escapeHtml_(r[C.ID]) +
      "</b>: " +
      escapeHtml_(r[C.NAME]) +
      "\n";
    msg +=
      "   📍 " +
      escapeHtml_(r[C.LOC]) +
      " | คงเหลือ: " +
      r[C.TOTAL] +
      " (" +
      escapeHtml_(r[C.STATUS]) +
      ")\n\n";

    buttons.push([
      {
        text: "🔍 ดูรายละเอียด " + r[C.ID],
        callback_data: "view_" + r[C.ID],
      },
    ]);
  });

  buttons.push([{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }]);

  sendTelegramMessage_(chatId, msg, { inline_keyboard: buttons });
}

function sendItemDetailsBot_(chatId, code) {
  const C = CONFIG.COL;
  const data = baseData_();
  const item = data.assets.find(
    (r) =>
      String(r[C.ID]).trim().toLowerCase() ===
        String(code).trim().toLowerCase() ||
      codeMatch_(code, String(r[C.ID]).trim()),
  );

  if (!item) {
    sendTelegramMessage_(
      chatId,
      "❌ ไม่พบอุปกรณ์รหัส: <b>" + escapeHtml_(code) + "</b>",
    );
    return;
  }

  let msg =
    "📦 <b>รายละเอียดอุปกรณ์: " +
    escapeHtml_(item[C.ID]) +
    "</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n";
  msg += "🔹 <b>ชื่อรายการ:</b> " + escapeHtml_(item[C.NAME]) + "\n";
  msg += "📁 <b>หมวดหมู่:</b> " + escapeHtml_(item[C.CAT]) + "\n";
  if (item[C.BOX]) msg += "📦 <b>กล่อง:</b> " + escapeHtml_(item[C.BOX]) + "\n";
  msg += "📍 <b>สถานที่เก็บ:</b> " + escapeHtml_(item[C.LOC]) + "\n";
  msg +=
    "📊 <b>คงเหลือรวม:</b> " +
    item[C.TOTAL] +
    " (BTT: " +
    item[C.BTT] +
    ", TKE: " +
    item[C.TKE] +
    ")\n";
  msg += "🏷️ <b>สถานะ:</b> " + escapeHtml_(item[C.STATUS]) + "\n";
  if (item[C.REMARK]) {
    msg += "📝 <b>หมายเหตุ:</b> " + escapeHtml_(item[C.REMARK]) + "\n";
  }

  const rawImg = item[C.IMG];
  const firstPic = rawImg ? rawImg.split(",")[0].trim() : null;

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: "🌐 ดูในเว็บ / สแกนเบิก",
          url: appUrl_() + "?code=" + encodeURIComponent(item[C.ID]),
        },
      ],
      [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
    ],
  };

  if (firstPic && /^https?:\/\//i.test(firstPic)) {
    sendTelegramPhoto_(chatId, firstPic, msg, keyboard);
  } else {
    sendTelegramMessage_(chatId, msg, keyboard);
  }
}

function formatAiToTelegramHtml_(text) {
  let safe = escapeHtml_(text || "");
  safe = safe.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  return safe;
}

function answerWithAI_(chatId, userQuery, userName) {
  sendChatAction_(chatId, "typing");

  try {
    const aiRes = askAI(userQuery, "", userName, "telegram_bot_" + chatId, []);

    if (aiRes && aiRes.success && aiRes.answer) {
      const formatted = formatAiToTelegramHtml_(aiRes.answer);
      sendTelegramMessage_(
        chatId,
        "🤖 <b>BTT AI Assistant:</b>\n\n" + formatted,
        {
          inline_keyboard: [
            [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
          ],
        },
      );
    } else {
      const errMsg =
        (aiRes && aiRes.message) || "ไม่สามารถประมวลผลคำตอบได้ในขณะนี้";
      sendTelegramMessage_(chatId, "⚠️ " + escapeHtml_(errMsg), {
        inline_keyboard: [
          [{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }],
        ],
      });
    }
  } catch (err) {
    sendTelegramMessage_(
      chatId,
      "⚠️ เกิดข้อผิดพลาด: " + escapeHtml_(err.toString()),
    );
  }
}

// ==========================================
// 📬 TELEGRAM API HELPERS & TRIGGERS
// ==========================================

function sendTelegramMessage_(chatId, htmlText, inlineKeyboard) {
  const token = tgToken_();
  if (!token || token === "YOUR_TELEGRAM_BOT_TOKEN") return;

  const url = "https://api.telegram.org/bot" + token + "/sendMessage";
  const payload = {
    chat_id: chatId,
    text: htmlText,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };

  if (inlineKeyboard) payload.reply_markup = JSON.stringify(inlineKeyboard);

  const res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  // Fallback หาก HTML Parse Error ให้ส่งแบบข้อความธรรมดาแทน เพื่อไม่ให้บอทเงียบ
  if (res.getResponseCode() !== 200) {
    const plainPayload = {
      chat_id: chatId,
      text: String(htmlText).replace(/<[^>]+>/g, ""),
      disable_web_page_preview: true,
    };
    if (inlineKeyboard)
      plainPayload.reply_markup = JSON.stringify(inlineKeyboard);
    UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(plainPayload),
      muteHttpExceptions: true,
    });
  }
}

function sendTelegramPhoto_(chatId, photoUrl, captionHtml, inlineKeyboard) {
  const token = tgToken_();
  if (!token || token === "YOUR_TELEGRAM_BOT_TOKEN") return;

  const url = "https://api.telegram.org/bot" + token + "/sendPhoto";
  const payload = {
    chat_id: chatId,
    photo: photoUrl,
    caption: captionHtml,
    parse_mode: "HTML",
  };

  if (inlineKeyboard) payload.reply_markup = JSON.stringify(inlineKeyboard);

  const res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  // ถ้ารูปโหลดไม่ขึ้นหรือเกินขนาด ให้ส่งเป็นข้อความแทน
  if (res.getResponseCode() !== 200) {
    sendTelegramMessage_(chatId, captionHtml, inlineKeyboard);
  }
}

function sendChatAction_(chatId, action) {
  const token = tgToken_();
  if (!token) return;
  UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/sendChatAction",
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ chat_id: chatId, action: action || "typing" }),
      muteHttpExceptions: true,
    },
  );
}

function answerCallbackQuery_(callbackId, text) {
  const token = tgToken_();
  if (!token) return;
  UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/answerCallbackQuery",
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ callback_query_id: callbackId, text: text }),
      muteHttpExceptions: true,
    },
  );
}

function escapeHtml_(text) {
  if (text == null) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatThaiDateTime_(date) {
  return Utilities.formatDate(date, "Asia/Bangkok", "dd/MM/yyyy HH:mm:ss");
}

function sendDailySummaryTrigger() {
  const chatId = CONFIG.TELEGRAM_CHAT_ID;
  if (chatId && chatId !== "YOUR_CHAT_ID") {
    sendSummaryReport_(chatId);
    sendOverdueReport_(chatId);
  }
}

/**
 * 🛠️ ตั้งค่า Telegram Token ผ่าน Editor (ปลอดภัยกว่าเก็บในโค้ด)
 */
function setTelegramToken(token) {
  ownerOnly_();
  PropertiesService.getScriptProperties().setProperty(
    "TELEGRAM_TOKEN",
    String(token || "").trim(),
  );
  return "บันทึก TELEGRAM_TOKEN สำเร็จ";
}

/**
 * 🛠️ ตั้งค่า Webhook พร้อมสร้าง Secret Token อัตโนมัติ (รันครั้งเดียวใน Editor)
 */
function setupTelegramWebhook() {
  ownerOnly_();
  const token = tgToken_();
  if (!token)
    throw new Error("ยังไม่ได้ตั้ง TELEGRAM_TOKEN ใน Script Properties");

  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty("TELEGRAM_WEBHOOK_SECRET");
  if (!secret) {
    secret = Utilities.getUuid().replace(/-/g, "");
    props.setProperty("TELEGRAM_WEBHOOK_SECRET", secret);
  }

  const webhookUrl = appUrl_() + "?secret=" + encodeURIComponent(secret);
  const url =
    "https://api.telegram.org/bot" +
    token +
    "/setWebhook?url=" +
    encodeURIComponent(webhookUrl);
  const response = UrlFetchApp.fetch(url);
  Logger.log("Webhook Result: " + response.getContentText());
}

/**
 * ⏰ ตั้งเวลา Trigger รายงานสรุปทุกเช้า 08:00 น.
 */
function setupDailyReportTrigger() {
  ownerOnly_();
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach((t) => {
    if (t.getHandlerFunction() === "sendDailySummaryTrigger") {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger("sendDailySummaryTrigger")
    .timeBased()
    .everyDays(1)
    .atHour(CONFIG.AI_COMMAND_CENTER.AUTO_REPORT_HOUR || 8)
    .create();

  Logger.log("ตั้งค่า Daily Report Trigger เรียบร้อยแล้ว!");
}

/**
 * 🔔 แจ้งเตือนเข้า Telegram เมื่อมีการเบิก/คืน (ไม่ทำให้ระบบหลักล้มถ้าส่งไม่สำเร็จ)
 */
function notifyTelegram_(htmlText) {
  try {
    const ids = [];
    [CONFIG.TELEGRAM_CHAT_ID, CONFIG.TELEGRAM_ADMIN_CHAT_ID].forEach((id) => {
      const s = String(id || "").trim();
      if (s && s !== "YOUR_CHAT_ID" && ids.indexOf(s) < 0) ids.push(s);
    });
    ids.forEach((id) => sendTelegramMessage_(id, htmlText));
  } catch (e) {
    console.error("notifyTelegram_ error: " + e);
  }
}

function itemNameByCode_(code) {
  try {
    const sh = assetSheet_();
    const r = findAssetRow_(sh, code);
    return r > 0 ? String(sh.getRange(r, CONFIG.COL.NAME + 1).getValue()) : "";
  } catch (e) {
    return "";
  }
}

// ==========================================
// 🎨 LINE FLEX & NOTIFICATION HELPERS (bcc...)
// ==========================================

function bccStr_(v, fallback) {
  const s = String(v == null ? "" : v)
    .replace(/^'/, "")
    .trim();
  return s || (fallback == null ? "-" : fallback);
}

function bccClip_(v, maxLen) {
  const s = String(v == null ? "" : v)
    .replace(/\s+/g, " ")
    .trim();
  const lim = maxLen || 80;
  return s.length > lim ? s.slice(0, lim - 1) + "…" : s;
}

function bccUtf8Bytes_(obj) {
  return Utilities.newBlob(JSON.stringify(obj), "application/json").getBytes()
    .length;
}

function bccItemNameMap_() {
  try {
    const sh = assetSheet_();
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return {};
    const maxCol = Math.max(CONFIG.COL.ID, CONFIG.COL.NAME) + 1;
    const rows = sh.getRange(2, 1, lastRow - 1, maxCol).getValues();
    return buildAssetNameMap_(rows);
  } catch (e) {
    return null;
  }
}

function bccInfoRow_(label, value, valueColor) {
  return {
    type: "box",
    layout: "baseline",
    spacing: "sm",
    contents: [
      {
        type: "text",
        text: bccStr_(label, "-"),
        color: "#64748B",
        size: "xs",
        flex: 3,
        wrap: true,
      },
      {
        type: "text",
        text: bccClip_(bccStr_(value, "-"), 120),
        color: valueColor || "#0F172A",
        size: "xs",
        weight: "bold",
        flex: 7,
        wrap: true,
      },
    ],
  };
}

function bccFlexSection_(title, color, bgColor, lines, maxShow) {
  if (!lines || !lines.length) return null;
  const lim = maxShow || 15;
  const rows = [
    {
      type: "text",
      text: bccClip_(bccStr_(title, "-"), 100),
      size: "xs",
      weight: "bold",
      color: color,
      wrap: true,
    },
  ];
  lines.slice(0, lim).forEach((ln) => {
    rows.push({
      type: "text",
      text: "• " + bccClip_(bccStr_(ln, "-"), 160),
      size: "xs",
      color: "#1E293B",
      wrap: true,
      margin: "xs",
    });
  });
  if (lines.length > lim) {
    rows.push({
      type: "text",
      text: "...และอีก " + (lines.length - lim) + " รายการ",
      size: "xxs",
      color: "#64748B",
      margin: "xs",
    });
  }
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: bgColor,
    cornerRadius: "md",
    paddingAll: "10px",
    margin: "md",
    contents: rows,
  };
}

function bccMakeFlexCard_(opts) {
  const headerContents = [];
  if (opts.badge) {
    headerContents.push({
      type: "text",
      text: bccClip_(bccStr_(opts.badge, "แจ้งเตือน"), 40),
      size: "xxs",
      color: "#E2E8F0",
      weight: "bold",
      wrap: true,
    });
  }
  headerContents.push({
    type: "text",
    text: bccClip_(bccStr_(opts.title, "BTT Field Tool"), 80),
    size: "md",
    color: "#FFFFFF",
    weight: "bold",
    wrap: true,
    margin: opts.badge ? "xs" : "none",
  });
  if (opts.subtitle) {
    headerContents.push({
      type: "text",
      text: bccClip_(bccStr_(opts.subtitle, "-"), 100),
      size: "xs",
      color: "#F1F5F9",
      wrap: true,
      margin: "xs",
    });
  }

  const bodyContents = [];
  (opts.infoRows || []).forEach((r) => {
    if (r) bodyContents.push(r);
  });
  (opts.sections || []).forEach((s) => {
    if (s) bodyContents.push(s);
  });
  if (!bodyContents.length) {
    bodyContents.push({
      type: "text",
      text: "-",
      size: "xs",
      color: "#64748B",
    });
  }

  const bubble = {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: opts.headerColor || "#2563EB",
      paddingAll: "14px",
      contents: headerContents,
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      paddingAll: "14px",
      contents: bodyContents,
    },
  };

  const validButtons = (opts.buttons || []).filter(
    (b) => b && b.label && b.text,
  );
  if (validButtons.length) {
    bubble.footer = {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      paddingAll: "12px",
      contents: validButtons.slice(0, 2).map((b) => ({
        type: "button",
        style: b.style || "secondary",
        height: "sm",
        action: {
          type: "message",
          label: bccClip_(b.label, 20),
          text: String(b.text),
        },
      })),
    };
  }

  return {
    type: "flex",
    altText: bccClip_(bccStr_(opts.altText, "แจ้งเตือนระบบ BTT Tools"), 380),
    contents: bubble,
  };
}

function bccPushLineFlex_(fallbackText, flexMsg) {
  if (typeof sendLineGroupNotify_ !== "function") return false;
  try {
    const bytes = flexMsg ? bccUtf8Bytes_(flexMsg) : 999999;
    const useFlex = !!flexMsg && bytes <= 28000;
    if (!useFlex && flexMsg) {
      Logger.log(
        "LINE Flex skipped (bytes=" + bytes + "), using text fallback",
      );
    }
    const res = useFlex
      ? sendLineGroupNotify_(fallbackText, [flexMsg])
      : sendLineGroupNotify_(fallbackText);

    if (res && res.ok === false && res.status === 400 && useFlex) {
      Logger.log("LINE Flex HTTP 400 -> retry plain text: " + (res.body || ""));
      sendLineGroupNotify_(fallbackText);
    }
    return true;
  } catch (err) {
    Logger.log("LINE Flex push error: " + err);
    try {
      sendLineGroupNotify_(fallbackText);
      return true;
    } catch (e2) {
      Logger.log("LINE text fallback error: " + e2);
    }
  }
  return false;
}

// ==========================================
// 🔔 NOTIFICATIONS (Telegram + LINE Flex)
// ==========================================

function notifyBorrow_(
  borrower,
  project,
  place,
  items,
  operator,
  skippedItems,
) {
  const list = Array.isArray(items) ? items : [];
  const skipped = Array.isArray(skippedItems) ? skippedItems : [];
  const cleanBorrower = bccStr_(borrower, "-");
  const cleanProject = bccStr_(project, "-");
  const cleanPlace = bccStr_(place, "-");
  const cleanOperator = bccStr_(operator, "");
  const nowTxt = formatThaiDateTime_(new Date());

  // อ่านชื่ออุปกรณ์ครั้งเดียวถ้าเบิกหลายรายการ (ลดรอบเปิดชีต)
  const nameMap = list.length > 1 ? bccItemNameMap_() : null;
  const resolved = list.map((it) => {
    const obj = it || {};
    const code = bccStr_(obj.itemCode, "-");
    const nm = nameMap ? nameMap[code] || "" : itemNameByCode_(code) || "";
    const qty = Number(obj.quantity) || 1;
    const box = obj._box ? bccStr_(obj._box, "") : "";
    const mode = obj._mode ? bccStr_(obj._mode, "ยกกล่อง") : "ยกกล่อง";
    return { code: code, name: nm, qty: qty, box: box, mode: mode };
  });

  // --- 1) Telegram ---
  const header =
    "📤 <b>มีการเบิกอุปกรณ์</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 ผู้เบิก: <b>" +
    escapeHtml_(cleanBorrower) +
    "</b>\n" +
    "🏢 โครงการ: " +
    escapeHtml_(cleanProject) +
    "\n" +
    "📍 สถานที่ใช้งาน: " +
    escapeHtml_(cleanPlace) +
    "\n" +
    "🕒 เวลา: " +
    nowTxt +
    "\n\n" +
    "<b>รายการ (" +
    resolved.length +
    "):</b>\n";

  let footer = "";
  if (skipped.length) {
    footer +=
      "\n⚠️ <b>เบิกไม่ครบกล่อง (ไม่ได้เอาไปด้วย " +
      skipped.length +
      " ชิ้น):</b>\n";
    let skipShown = 0;
    for (let i = 0; i < skipped.length && i < 15; i++) {
      const line = "  • " + escapeHtml_(bccClip_(skipped[i], 140)) + "\n";
      if (footer.length + line.length > 1400 && skipShown > 0) break;
      footer += line;
      skipShown++;
    }
    if (skipped.length > skipShown) {
      footer +=
        "  <i>...และอีก " + (skipped.length - skipShown) + " ชิ้น</i>\n";
    }
  }
  if (cleanOperator && cleanOperator !== cleanBorrower) {
    footer += "\n✍️ ทำรายการโดย: " + escapeHtml_(cleanOperator);
  }

  const maxBody = Math.max(400, 3900 - header.length - footer.length);
  let body = "";
  let shown = 0;
  for (let i = 0; i < resolved.length && i < 25; i++) {
    const it = resolved[i];
    const tag = it.box
      ? " [" + escapeHtml_(it.mode) + " " + escapeHtml_(it.box) + "]"
      : "";
    const line =
      i +
      1 +
      ". <code>" +
      escapeHtml_(it.code) +
      "</code>" +
      (it.name ? " - " + escapeHtml_(it.name) : "") +
      " × <b>" +
      it.qty +
      "</b>" +
      tag +
      "\n";
    if (body.length + line.length > maxBody && shown > 0) break;
    body += line;
    shown++;
  }
  if (resolved.length > shown) {
    body += "<i>...และอีก " + (resolved.length - shown) + " รายการ</i>\n";
  }

  notifyTelegram_(header + body + footer);

  // --- 2) LINE Flex (fallback เป็นข้อความธรรมดา / lineNotifyBorrow_) ---
  const lineItemLines = resolved.map((it) => {
    const tag = it.box ? " [" + it.mode + " " + it.box + "]" : "";
    return it.code + (it.name ? " " + it.name : "") + " ×" + it.qty + tag;
  });

  const plainLines = [
    "📤 มีการเบิกอุปกรณ์" + (skipped.length ? " (ไม่ครบกล่อง)" : ""),
    "ผู้เบิก: " + cleanBorrower,
    "โครงการ: " + cleanProject,
    "สถานที่: " + cleanPlace,
    "เวลา: " + nowTxt,
    "",
    "รายการ (" + resolved.length + "):",
  ];
  lineItemLines.slice(0, 20).forEach((ln) => plainLines.push("• " + ln));
  if (lineItemLines.length > 20) {
    plainLines.push("...และอีก " + (lineItemLines.length - 20) + " รายการ");
  }
  if (skipped.length) {
    plainLines.push("", "⚠️ ไม่ได้เอาไปด้วย (" + skipped.length + " ชิ้น):");
    skipped.slice(0, 10).forEach((s) => plainLines.push("• " + s));
    if (skipped.length > 10) {
      plainLines.push("...และอีก " + (skipped.length - 10) + " ชิ้น");
    }
  }
  if (cleanOperator && cleanOperator !== cleanBorrower) {
    plainLines.push("", "ทำรายการโดย: " + cleanOperator);
  }
  const fallbackText = plainLines.join("\n");

  const uniqueBoxes = [];
  resolved.forEach((it) => {
    if (it.box && uniqueBoxes.indexOf(it.box) < 0) uniqueBoxes.push(it.box);
  });

  const infoRows = [
    bccInfoRow_("ผู้เบิก", cleanBorrower),
    bccInfoRow_("โครงการ", cleanProject),
    bccInfoRow_("หน้างาน", cleanPlace),
  ];
  if (cleanOperator && cleanOperator !== cleanBorrower) {
    infoRows.push(bccInfoRow_("ผู้ทำรายการ", cleanOperator));
  }
  infoRows.push(bccInfoRow_("เวลา", nowTxt, "#475569"));

  const sections = [
    bccFlexSection_(
      "รายการที่เบิก (" + resolved.length + " รายการ)",
      "#1D4ED8",
      "#EFF6FF",
      lineItemLines,
      15,
    ),
  ];
  if (skipped.length) {
    sections.push(
      bccFlexSection_(
        "⚠️ ไม่ได้เอาไปด้วย (" + skipped.length + " ชิ้น)",
        "#B45309",
        "#FFFBEB",
        skipped,
        10,
      ),
    );
  }

  const buttons = [{ label: "ดูของกำลังยืม", text: "!ยืม" }];
  if (uniqueBoxes.length === 1) {
    buttons.unshift({
      label: "เช็ก " + uniqueBoxes[0],
      text: "!กล่อง " + uniqueBoxes[0],
    });
  }

  const flexMsg = bccMakeFlexCard_({
    altText:
      "📤 เบิกอุปกรณ์ " +
      resolved.length +
      " รายการ · " +
      cleanBorrower +
      " (" +
      cleanPlace +
      ")",
    headerColor: skipped.length ? "#D97706" : "#2563EB",
    badge: skipped.length ? "เบิกไม่ครบกล่อง" : "เบิกอุปกรณ์",
    title: "เบิกออก " + resolved.length + " รายการ",
    subtitle: cleanBorrower + " · " + cleanPlace,
    infoRows: infoRows,
    sections: sections,
    buttons: buttons,
  });

  if (typeof sendLineGroupNotify_ === "function") {
    bccPushLineFlex_(fallbackText, flexMsg);
  } else if (typeof lineNotifyBorrow_ === "function") {
    try {
      lineNotifyBorrow_({
        borrower: cleanBorrower,
        project: cleanProject !== "-" ? cleanProject : "",
        place: cleanPlace !== "-" ? cleanPlace : "",
        operator: cleanOperator || cleanBorrower,
        items: resolved.map((it) => ({
          code: it.code,
          name: (
            it.name + (it.box ? " [" + it.mode + " " + it.box + "]" : "")
          ).trim(),
          qty: it.qty,
        })),
        remark: skipped.length
          ? "เบิกไม่ครบกล่อง (ไม่ได้เอาไป " +
            skipped.length +
            " ชิ้น): " +
            skipped.join(", ")
          : "",
      });
    } catch (err) {
      Logger.log("LINE notifyBorrow_ error: " + err);
    }
  }
}

function notifyReturn_(code, qty, borrower, returnedBy, retLoc, boxNote) {
  const cleanCode = bccStr_(code, "-");
  const nm = itemNameByCode_(cleanCode) || "";
  const cleanBorrower = bccStr_(borrower, "-");
  const cleanReturner = bccStr_(returnedBy, "-");
  const cleanLoc = bccStr_(retLoc, "-");
  const retQty = Number(qty) || 1;
  const nowTxt = formatThaiDateTime_(new Date());

  let cleanBoxNote = String(boxNote || "")
    .replace(/^\s*\|\s*/, "")
    .trim();
  if (cleanBoxNote.length > 1500) {
    const cut = cleanBoxNote.lastIndexOf(", ", 1497);
    cleanBoxNote = cleanBoxNote.slice(0, cut > 800 ? cut : 1497) + "...";
  }

  // --- 1) Telegram ---
  let msg =
    "📥 <b>มีการคืนอุปกรณ์</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "🔹 <code>" +
    escapeHtml_(cleanCode) +
    "</code>" +
    (nm ? " - " + escapeHtml_(nm) : "") +
    " × <b>" +
    retQty +
    "</b>\n" +
    "👤 ผู้เบิก: " +
    escapeHtml_(cleanBorrower) +
    "\n" +
    "↩️ ผู้คืน: <b>" +
    escapeHtml_(cleanReturner) +
    "</b>\n" +
    "📍 วางไว้ที่: " +
    escapeHtml_(cleanLoc) +
    "\n" +
    "🕒 เวลา: " +
    nowTxt;

  if (cleanBoxNote) {
    msg += "\n" + escapeHtml_(cleanBoxNote);
  }
  notifyTelegram_(msg);

  // --- 2) LINE Flex (เปลี่ยนสีตามสถานะกล่องใน boxNote) ---
  const hasLost = cleanBoxNote.indexOf("สงสัยสูญหาย") >= 0;
  const hasMissing =
    cleanBoxNote.indexOf("ยังขาด") >= 0 ||
    cleanBoxNote.indexOf("ลืมไว้หน้างาน") >= 0;
  const boxMatch = cleanBoxNote.match(/กล่อง\s+([A-Za-z0-9_-]+)/i);
  const boxTag = boxMatch ? boxMatch[1] : "";

  const headerColor = hasLost ? "#DC2626" : hasMissing ? "#D97706" : "#059669";
  const badgeText = hasLost
    ? "คืนรายชิ้น · มีของสงสัยสูญหาย"
    : hasMissing
      ? "คืนรายชิ้น · กล่องยังไม่ครบ"
      : "คืนอุปกรณ์";

  const plainLines = [
    "📥 มีการคืนอุปกรณ์",
    cleanCode + (nm ? " - " + nm : "") + " ×" + retQty,
    "ผู้เบิก: " + cleanBorrower + " | ผู้คืน: " + cleanReturner,
    "วางไว้ที่: " + cleanLoc,
    "เวลา: " + nowTxt,
  ];
  if (cleanBoxNote) plainLines.push(cleanBoxNote);
  const fallbackText = plainLines.join("\n");

  const infoRows = [
    bccInfoRow_("อุปกรณ์", cleanCode + (nm ? " · " + nm : "")),
    bccInfoRow_("จำนวน", "× " + retQty),
    bccInfoRow_("ผู้เบิก", cleanBorrower),
    bccInfoRow_("ผู้คืน", cleanReturner),
    bccInfoRow_("วางไว้ที่", cleanLoc),
    bccInfoRow_("เวลา", nowTxt, "#475569"),
  ];

  const sections = [];
  if (cleanBoxNote) {
    sections.push(
      bccFlexSection_(
        "สถานะกล่อง",
        hasLost ? "#B91C1C" : hasMissing ? "#B45309" : "#047857",
        hasLost ? "#FEF2F2" : hasMissing ? "#FFFBEB" : "#ECFDF5",
        [cleanBoxNote],
        3,
      ),
    );
  }

  const buttons = [{ label: "ดูของกำลังยืม", text: "!ยืม" }];
  if (boxTag) {
    buttons.unshift({ label: "เช็ก " + boxTag, text: "!กล่อง " + boxTag });
  }

  const flexMsg = bccMakeFlexCard_({
    altText:
      "📥 คืน " + cleanCode + (nm ? " " + nm : "") + " · โดย " + cleanReturner,
    headerColor: headerColor,
    badge: badgeText,
    title: cleanCode + " ×" + retQty,
    subtitle: nm || "คืนเข้าคลังเรียบร้อย",
    infoRows: infoRows,
    sections: sections,
    buttons: buttons,
  });

  if (typeof sendLineGroupNotify_ === "function") {
    bccPushLineFlex_(fallbackText, flexMsg);
  } else if (typeof lineNotifyReturn_ === "function") {
    try {
      const remarkParts = [];
      if (cleanLoc !== "-") remarkParts.push("วางไว้ที่: " + cleanLoc);
      if (cleanBoxNote) remarkParts.push(cleanBoxNote);
      lineNotifyReturn_({
        returner: cleanReturner,
        borrower: cleanBorrower,
        items: [{ code: cleanCode, name: nm, qty: retQty }],
        remark: remarkParts.join("\n"),
      });
    } catch (err) {
      Logger.log("LINE notifyReturn_ error: " + err);
    }
  }
}

function notifyReturnBox_(
  box,
  returnedCodes,
  borrower,
  returnedBy,
  retLoc,
  missingList,
  missingDetails,
) {
  const cleanBox = bccStr_(box, "-");
  const cleanBorrower = bccStr_(borrower, "-");
  const cleanReturner = bccStr_(returnedBy, "-");
  const cleanLoc = bccStr_(retLoc, "-");
  const codes = Array.isArray(returnedCodes) ? returnedCodes : [];
  const missing = Array.isArray(missingList) ? missingList : [];
  const details = Array.isArray(missingDetails) ? missingDetails : [];
  const nowTxt = formatThaiDateTime_(new Date());

  const lostArr = [];
  const leftArr = [];
  const otherArr = [];

  if (details.length) {
    details.forEach((d) => {
      if (!d) return;
      const label =
        bccStr_(d.code, "") +
        (d.name ? " " + String(d.name).trim() : "") +
        (d.place && d.place !== "-" ? " (หน้างาน: " + d.place + ")" : "");
      if (d.reason === "สงสัยสูญหาย") lostArr.push(label);
      else if (d.reason === "ลืมไว้หน้างาน") leftArr.push(label);
      else otherArr.push(label);
    });
  } else if (missing.length) {
    missing.forEach((m) => {
      const s = String(m || "").trim();
      if (!s) return;
      if (s.indexOf("สงสัยสูญหาย") >= 0) lostArr.push(s);
      else if (s.indexOf("ลืมไว้หน้างาน") >= 0) leftArr.push(s);
      else otherArr.push(s);
    });
  }

  const totalMissing = lostArr.length + leftArr.length + otherArr.length;

  let rem = null;
  if (
    !totalMissing &&
    typeof boxRemainingSummary_ === "function" &&
    typeof borrowSheet_ === "function"
  ) {
    try {
      rem = boxRemainingSummary_(borrowSheet_(), cleanBox);
    } catch (err) {
      Logger.log("boxRemainingSummary_ error: " + err);
    }
  }

  // --- 1) Telegram ---
  const tgCodeLimit = 40;
  const tgCodes = codes
    .slice(0, tgCodeLimit)
    .map((c) => "<code>" + escapeHtml_(c) + "</code>")
    .join(", ");
  const tgCodesMore =
    codes.length > tgCodeLimit
      ? " <i>...และอีก " + (codes.length - tgCodeLimit) + " ชิ้น</i>"
      : "";

  const addTgSection = (titleHtml, arr, maxItems) => {
    if (!arr.length) return "";
    const lim = maxItems || 20;
    let s = "\n" + titleHtml + "\n";
    arr.slice(0, lim).forEach((m) => {
      s += "  • " + escapeHtml_(m) + "\n";
    });
    if (arr.length > lim) {
      s += "  <i>...และอีก " + (arr.length - lim) + " รายการ</i>\n";
    }
    return s;
  };

  let msg =
    "📥 <b>คืนอุปกรณ์ยกกล่อง " +
    escapeHtml_(cleanBox) +
    "</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 ผู้เบิก: <b>" +
    escapeHtml_(cleanBorrower) +
    "</b> | ผู้คืน: <b>" +
    escapeHtml_(cleanReturner) +
    "</b>\n" +
    "📍 วางไว้ที่: " +
    escapeHtml_(cleanLoc) +
    "\n" +
    "🕒 เวลา: " +
    nowTxt +
    "\n" +
    "✅ คืนแล้ว (" +
    codes.length +
    " ชิ้น): " +
    (tgCodes || "-") +
    tgCodesMore +
    "\n";

  if (totalMissing) {
    msg += addTgSection(
      "🚨 <b>สงสัยสูญหาย (" + lostArr.length + " ชิ้น) — กรุณาเร่งติดตาม!:</b>",
      lostArr,
      20,
    );
    msg += addTgSection(
      "📍 <b>ลืมไว้หน้างาน (" + leftArr.length + " ชิ้น):</b>",
      leftArr,
      20,
    );
    msg += addTgSection(
      "⚠️ <b>ค้างคืนจากกล่อง (" + otherArr.length + " ชิ้น):</b>",
      otherArr,
      20,
    );
  } else if (rem && rem.remaining > 0) {
    msg += addTgSection(
      "⚠️ <b>คืนชุดนี้แล้ว แต่ในกล่องยังเหลือค้างอีก " +
        rem.remaining +
        " รายการ:</b>",
      rem.items || [],
      20,
    );
  } else {
    msg += "\n🟢 <b>คืนครบทั้งกล่องเรียบร้อย</b>\n";
  }

  if (msg.length > 3950) {
    const cut = msg.lastIndexOf("\n", 3900);
    msg = msg.slice(0, cut > 500 ? cut : 3900) + "\n<i>...(ตัดทอนข้อความ)</i>";
  }

  notifyTelegram_(msg);

  // --- 2) LINE Flex ---
  const addPlainSection = (arrOut, title, arr, maxItems) => {
    if (!arr.length) return;
    const lim = maxItems || 20;
    arrOut.push("", title);
    arr.slice(0, lim).forEach((m) => arrOut.push("• " + m));
    if (arr.length > lim) {
      arrOut.push("...และอีก " + (arr.length - lim) + " รายการ");
    }
  };

  const lineCodeLimit = 30;
  const lineCodePreview =
    codes.slice(0, lineCodeLimit).join(", ") +
    (codes.length > lineCodeLimit
      ? " ...และอีก " + (codes.length - lineCodeLimit) + " ชิ้น"
      : "");

  const plainLines = [
    "📥 คืนอุปกรณ์ยกกล่อง " + cleanBox,
    "เวลา: " + nowTxt,
    "ผู้เบิก: " + cleanBorrower + " | ผู้คืน: " + cleanReturner,
    "วางไว้ที่: " + cleanLoc,
    "✅ คืนแล้ว (" + codes.length + " ชิ้น): " + (lineCodePreview || "-"),
  ];
  if (totalMissing) {
    addPlainSection(
      plainLines,
      "🚨 สงสัยสูญหาย (" + lostArr.length + " ชิ้น) — กรุณาเร่งติดตาม!:",
      lostArr,
      20,
    );
    addPlainSection(
      plainLines,
      "📍 ลืมไว้หน้างาน (" + leftArr.length + " ชิ้น):",
      leftArr,
      20,
    );
    addPlainSection(
      plainLines,
      "⚠️ ค้างคืนจากกล่อง (" + otherArr.length + " ชิ้น):",
      otherArr,
      20,
    );
  } else if (rem && rem.remaining > 0) {
    addPlainSection(
      plainLines,
      "⚠️ คืนชุดนี้แล้ว แต่ในกล่องยังเหลือค้างอีก " +
        rem.remaining +
        " รายการ:",
      rem.items || [],
      20,
    );
  } else {
    plainLines.push("", "🟢 คืนครบทั้งกล่องเรียบร้อย");
  }
  const fallbackText = plainLines.join("\n");

  const hasRem = !totalMissing && rem && rem.remaining > 0;
  const headerColor = lostArr.length
    ? "#DC2626"
    : leftArr.length || otherArr.length || hasRem
      ? "#D97706"
      : "#059669";
  const badgeText = lostArr.length
    ? "🚨 พบของสงสัยสูญหาย"
    : leftArr.length || otherArr.length
      ? "⚠️ คืนกล่องไม่ครบ"
      : hasRem
        ? "คืนรอบนี้ครบ (ยังค้างเก่า)"
        : "คืนกล่องครบชุด";

  const infoRows = [
    bccInfoRow_("กล่อง", cleanBox),
    bccInfoRow_("ผู้เบิก / ผู้คืน", cleanBorrower + " / " + cleanReturner),
    bccInfoRow_("วางไว้ที่", cleanLoc),
    bccInfoRow_("คืนแล้ว", codes.length + " ชิ้น", "#047857"),
    bccInfoRow_("เวลา", nowTxt, "#475569"),
  ];

  const sections = [
    bccFlexSection_(
      "✅ รายการที่คืนแล้ว (" + codes.length + " ชิ้น)",
      "#047857",
      "#ECFDF5",
      [lineCodePreview || "-"],
      3,
    ),
  ];

  if (lostArr.length) {
    sections.push(
      bccFlexSection_(
        "🚨 สงสัยสูญหาย (" + lostArr.length + " ชิ้น) — เร่งติดตาม!",
        "#B91C1C",
        "#FEF2F2",
        lostArr,
        15,
      ),
    );
  }
  if (leftArr.length) {
    sections.push(
      bccFlexSection_(
        "📍 ลืมไว้หน้างาน (" + leftArr.length + " ชิ้น)",
        "#B45309",
        "#FFFBEB",
        leftArr,
        15,
      ),
    );
  }
  if (otherArr.length) {
    sections.push(
      bccFlexSection_(
        "⚠️ ค้างคืนจากกล่อง (" + otherArr.length + " ชิ้น)",
        "#B45309",
        "#FFFBEB",
        otherArr,
        15,
      ),
    );
  }
  if (hasRem) {
    sections.push(
      bccFlexSection_(
        "⚠️ ทั้งกล่องยังเหลือค้างอีก " + rem.remaining + " รายการ",
        "#B45309",
        "#FFFBEB",
        rem.items || [],
        15,
      ),
    );
  }

  const buttons = [{ label: "เช็ก " + cleanBox, text: "!กล่อง " + cleanBox }];
  if (totalMissing || hasRem) {
    buttons.push({ label: "ดูของหาย/ลืม", text: "!หาย" });
  } else {
    buttons.push({ label: "ดูของกำลังยืม", text: "!ยืม" });
  }

  const altStatus = lostArr.length
    ? "สงสัยสูญหาย " + lostArr.length
    : totalMissing
      ? "ขาด " + totalMissing + " ชิ้น"
      : hasRem
        ? "ยังค้างเก่า " + rem.remaining
        : "ครบชุด";

  const flexMsg = bccMakeFlexCard_({
    altText:
      "📥 คืนกล่อง " + cleanBox + " (" + altStatus + ") · โดย " + cleanReturner,
    headerColor: headerColor,
    badge: badgeText,
    title: "คืนกล่อง " + cleanBox,
    subtitle: "คืนแล้ว " + codes.length + " ชิ้น · " + altStatus,
    infoRows: infoRows,
    sections: sections,
    buttons: buttons,
  });

  bccPushLineFlex_(fallbackText, flexMsg);
}

/**
 * 🧪 ทดสอบสร้าง Flex Card คืนกล่อง (ไม่ส่งข้อความจริง ไม่เสียโควตา LINE)
 */
function testLineReturnBoxCardPreview() {
  ownerOnly_();
  const sampleDetails = [
    {
      code: "BTT-TO014",
      name: "สว่านไร้สาย",
      place: "E-gat แม่เมาะ",
      reason: "สงสัยสูญหาย",
    },
    {
      code: "BTT-TO019",
      name: "คีมย้ำหางปลา",
      place: "E-gat แม่เมาะ",
      reason: "ลืมไว้หน้างาน",
    },
  ];
  const flexMsg = bccMakeFlexCard_({
    altText: "📥 คืนกล่อง TOBOX-1 (สงสัยสูญหาย 1)",
    headerColor: "#DC2626",
    badge: "🚨 พบของสงสัยสูญหาย",
    title: "คืนกล่อง TOBOX-1",
    subtitle: "คืนแล้ว 3 ชิ้น · สงสัยสูญหาย 1",
    infoRows: [
      bccInfoRow_("กล่อง", "TOBOX-1"),
      bccInfoRow_("ผู้เบิก / ผู้คืน", "สมชาย / สมหญิง"),
      bccInfoRow_("วางไว้ที่", "คลัง BTT"),
      bccInfoRow_("คืนแล้ว", "3 ชิ้น", "#047857"),
      bccInfoRow_("เวลา", formatThaiDateTime_(new Date()), "#475569"),
    ],
    sections: [
      bccFlexSection_(
        "✅ รายการที่คืนแล้ว (3 ชิ้น)",
        "#047857",
        "#ECFDF5",
        ["BTT-TO001, BTT-TO002, BTT-TO003"],
        3,
      ),
      bccFlexSection_(
        "🚨 สงสัยสูญหาย (1 ชิ้น) — เร่งติดตาม!",
        "#B91C1C",
        "#FEF2F2",
        sampleDetails
          .filter((d) => d.reason === "สงสัยสูญหาย")
          .map((d) => d.code + " " + d.name + " (หน้างาน: " + d.place + ")"),
        15,
      ),
      bccFlexSection_(
        "📍 ลืมไว้หน้างาน (1 ชิ้น)",
        "#B45309",
        "#FFFBEB",
        sampleDetails
          .filter((d) => d.reason === "ลืมไว้หน้างาน")
          .map((d) => d.code + " " + d.name + " (หน้างาน: " + d.place + ")"),
        15,
      ),
    ],
    buttons: [
      { label: "เช็ก TOBOX-1", text: "!กล่อง TOBOX-1" },
      { label: "ดูของหาย/ลืม", text: "!หาย" },
    ],
  });
  Logger.log("flexBytes = " + bccUtf8Bytes_(flexMsg) + " (ต้องไม่เกิน 28000)");
  Logger.log(JSON.stringify(flexMsg, null, 2));
}

function testTelegram() {
  ownerOnly_();
  const token = tgToken_();
  Logger.log("ความยาว token: " + token.length);
  if (!token) {
    Logger.log("❌ ยังไม่ได้ตั้ง TELEGRAM_TOKEN ใน Script Properties");
    return;
  }

  const me = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/getMe",
    { muteHttpExceptions: true },
  );
  Logger.log("getMe: " + me.getContentText());

  const chat = String(CONFIG.TELEGRAM_CHAT_ID).trim();
  const res = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/sendMessage",
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ chat_id: chat, text: "✅ ทดสอบแจ้งเตือน" }),
      muteHttpExceptions: true,
    },
  );
  Logger.log(
    "sendMessage: " + res.getResponseCode() + " " + res.getContentText(),
  );
}

function findChatIds() {
  ownerOnly_();
  const token = tgToken_();
  UrlFetchApp.fetch("https://api.telegram.org/bot" + token + "/deleteWebhook");
  const r = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/getUpdates",
  );
  const j = JSON.parse(r.getContentText());
  const seen = {};
  (j.result || []).forEach(function (u) {
    const m = u.message || u.my_chat_member || u.channel_post;
    if (m && m.chat) seen[m.chat.id] = m.chat.title || m.chat.first_name || "";
  });
  Logger.log(JSON.stringify(seen, null, 2));
}

function sendBoxBot_(chatId, boxInput) {
  const C = CONFIG.COL;
  const want = normBox_(boxInput);
  if (!want) {
    sendTelegramMessage_(
      chatId,
      "⚠️ รูปแบบรหัสกล่องไม่ถูกต้อง เช่น <code>/box TOBOX-1</code>",
    );
    return;
  }
  const data = baseData_();
  const codeSet = {};
  const items = data.assets.filter((r) => {
    const ok = normBox_(r[C.BOX]) === want;
    if (ok) codeSet[String(r[C.ID] || "").trim()] = true;
    return ok;
  });

  const outs = data.borrows.filter(
    (r) =>
      r[8] === "กำลังยืม" &&
      (normBox_(r[14]) === want || codeSet[String(r[1] || "").trim()]),
  );

  if (!items.length && !outs.length) {
    sendTelegramMessage_(
      chatId,
      "❌ ไม่พบกล่อง <b>" + escapeHtml_(want) + "</b>",
    );
    return;
  }

  // เก็บเป็นอาร์เรย์ เผื่ออุปกรณ์ 1 รหัสถูกยืมมากกว่า 1 แถว
  const outByCode = {};
  let lostCnt = 0;
  let leftCnt = 0;
  let legacyMissCnt = 0;

  outs.forEach((r) => {
    const k = String(r[1] || "").trim();
    const m = String(r[15] || "").trim();
    if (m === "สงสัยสูญหาย") lostCnt++;
    else if (m === "ลืมไว้หน้างาน") leftCnt++;
    else if (m === "ค้างคืนจากกล่อง") legacyMissCnt++;
    (outByCode[k] = outByCode[k] || []).push(r);
  });

  const notReadyCnt = items.filter((r) => {
    const id = String(r[C.ID] || "").trim();
    return !outByCode[id] && String(r[C.STATUS] || "").trim() !== "พร้อมใช้งาน";
  }).length;

  let msg =
    "📦 <b>สถานะกล่อง " + escapeHtml_(want) + "</b>\n━━━━━━━━━━━━━━━━━━━━━━━\n";
  if (outs.length === 0 && notReadyCnt === 0) {
    msg += "🟢 <b>ครบชุด พร้อมใช้งาน</b> (" + items.length + " ชิ้น)\n\n";
  } else if (outs.length > 0) {
    const flagParts = [];
    if (lostCnt) flagParts.push("🚨 สงสัยสูญหาย " + lostCnt);
    if (leftCnt) flagParts.push("📍 ลืมไว้หน้างาน " + leftCnt);
    if (legacyMissCnt) flagParts.push("⚠️ ค้างคืนจากกล่อง " + legacyMissCnt);

    msg +=
      "🔴 <b>ไม่ครบชุด / กำลังถูกยืม</b> (ค้างออก " + outs.length + " รายการ";
    if (notReadyCnt > 0) msg += ", ไม่พร้อมใช้อีก " + notReadyCnt + " ชิ้น";
    msg += ")\n";
    if (flagParts.length) {
      msg += flagParts.join(" · ") + "\n";
    }
    msg += "\n";
  } else {
    msg +=
      "🟠 <b>มีของไม่พร้อมใช้งาน</b> (" +
      notReadyCnt +
      "/" +
      items.length +
      " ชิ้น)\n\n";
  }

  const modeTag = (b) => {
    const m = String(b[15] || "").trim() || (b[14] ? "ยกกล่อง" : "เดี่ยว");
    const prefix =
      m === "สงสัยสูญหาย"
        ? "🚨 "
        : m === "ลืมไว้หน้างาน"
          ? "📍 "
          : m === "ค้างคืนจากกล่อง"
            ? "⚠️ "
            : "";
    return prefix + "[" + escapeHtml_(m) + "]";
  };

  let shown = 0;
  for (let i = 0; i < items.length && i < 25; i++) {
    const r = items[i];
    const id = String(r[C.ID] || "").trim();
    const bList = outByCode[id] || [];
    const hasLost = bList.some(
      (x) => String(x[15] || "").trim() === "สงสัยสูญหาย",
    );
    const hasLegacyMissing = bList.some(
      (x) => String(x[15] || "").trim() === "ค้างคืนจากกล่อง",
    );
    const hasLeft = bList.some(
      (x) => String(x[15] || "").trim() === "ลืมไว้หน้างาน",
    );
    const st = String(r[C.STATUS] || "").trim();
    const icon = bList.length
      ? hasLost || hasLegacyMissing
        ? "🚨"
        : hasLeft
          ? "📍"
          : "🟡"
      : st === "พร้อมใช้งาน"
        ? "🟢"
        : "🔴";

    let block =
      i +
      1 +
      ". " +
      icon +
      " <code>" +
      escapeHtml_(id) +
      "</code> " +
      escapeHtml_(r[C.NAME] || "") +
      "\n";
    if (bList.length) {
      bList.forEach((b) => {
        const place = String(b[7] || "-").replace(/^'/, "");
        block +=
          "   ↳ " +
          modeTag(b) +
          " <b>" +
          escapeHtml_(b[6] || "-") +
          "</b> @ " +
          escapeHtml_(place) +
          " (" +
          escapeHtml_(b[4] || "-") +
          ")\n";
      });
    } else {
      block +=
        "   ↳ ที่เก็บ: " +
        escapeHtml_(r[C.LOC] || "-") +
        " (" +
        escapeHtml_(st || "ไม่ระบุ") +
        ")\n";
    }
    if (msg.length + block.length > 3500 && shown > 0) break;
    msg += block;
    shown++;
  }
  if (items.length > shown) {
    msg += "<i>...และอีก " + (items.length - shown) + " ชิ้น</i>\n";
  }

  // เผื่อมีรายการค้างยืมเดิมที่ผูกกล่องนี้ แต่ถูกย้ายออกจากกล่องในชีต Asset ไปแล้ว
  const orphanOuts = outs.filter((r) => !codeSet[String(r[1] || "").trim()]);
  if (orphanOuts.length) {
    msg +=
      "\n⚠️ <b>รายการค้างยืมเดิมที่เคยผูกกล่องนี้ (" +
      orphanOuts.length +
      "):</b>\n";
    let orphanShown = 0;
    for (let i = 0; i < orphanOuts.length && i < 10; i++) {
      const b = orphanOuts[i];
      const place = String(b[7] || "-").replace(/^'/, "");
      const line =
        "  • <code>" +
        escapeHtml_(b[1]) +
        "</code> " +
        modeTag(b) +
        " <b>" +
        escapeHtml_(b[6] || "-") +
        "</b> @ " +
        escapeHtml_(place) +
        " (" +
        escapeHtml_(b[4] || "-") +
        ")\n";
      if (msg.length + line.length > 3900 && orphanShown > 0) break;
      msg += line;
      orphanShown++;
    }
    if (orphanOuts.length > orphanShown) {
      msg +=
        "  <i>...และอีก " + (orphanOuts.length - orphanShown) + " รายการ</i>\n";
    }
  }

  sendTelegramMessage_(chatId, msg, {
    inline_keyboard: [[{ text: "🔙 กลับเมนูหลัก", callback_data: "cmd_menu" }]],
  });
}

function testSendLineFlexDemo() {
  ownerOnly_();
  const flexMsg = bccMakeFlexCard_({
    altText: "🧪 ทดสอบการ์ดแจ้งเตือน BTT-Tools",
    headerColor: "#DC2626",
    badge: "ทดสอบ · พบของสงสัยสูญหาย",
    title: "คืนกล่อง TOBOX-1 (ตัวอย่าง)",
    subtitle: "คืนแล้ว 3 ชิ้น · สงสัยสูญหาย 1",
    infoRows: [
      bccInfoRow_("กล่อง", "TOBOX-1"),
      bccInfoRow_("ผู้เบิก / ผู้คืน", "ทดสอบ / ทดสอบ"),
      bccInfoRow_("วางไว้ที่", "คลัง BTT"),
      bccInfoRow_("คืนแล้ว", "3 ชิ้น", "#047857"),
      bccInfoRow_("เวลา", formatThaiDateTime_(new Date()), "#475569"),
    ],
    sections: [
      bccFlexSection_(
        "✅ รายการที่คืนแล้ว (3 ชิ้น)",
        "#047857",
        "#ECFDF5",
        ["BTT-TO001, BTT-TO002, BTT-TO003"],
        3,
      ),
      bccFlexSection_(
        "🚨 สงสัยสูญหาย (1 ชิ้น) — ตัวอย่าง",
        "#B91C1C",
        "#FEF2F2",
        ["BTT-TO014 สว่านไร้สาย (หน้างาน: แม่เมาะ)"],
        10,
      ),
      bccFlexSection_(
        "📍 ลืมไว้หน้างาน (1 ชิ้น) — ตัวอย่าง",
        "#B45309",
        "#FFFBEB",
        ["BTT-TO019 คีมย้ำหางปลา (หน้างาน: แม่เมาะ)"],
        10,
      ),
    ],
    buttons: [
      { label: "เช็ก TOBOX-1", text: "!กล่อง TOBOX-1" },
      { label: "ดูของหาย/ลืม", text: "!หาย" },
    ],
  });
  bccPushLineFlex_("🧪 ทดสอบแจ้งเตือน BTT-Tools (ข้อความสำรอง)", flexMsg);
  Logger.log(
    "ส่งแล้ว — เช็กในกลุ่ม btt-tools-note และเมนู Executions หากไม่ขึ้นเป็นการ์ด",
  );
}
