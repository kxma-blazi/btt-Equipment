// ==========================================
// File: LineNotify.gs (Pro Dashboard & Zero-AI Smart Engine Edition)
// เชื่อมระบบ BTT-Tools (GAS) <-> Cloudflare Worker (btt-tools) <-> LINE OA
// Script Properties ที่ต้องมี:
//   - LINE_WORKER_URL   = https://btt-tools.my-kxma-ai.workers.dev
//   - LINE_RELAY_SECRET = (ตรงกับ RELAY_SECRET บน Cloudflare Worker)
// Script Properties เสริม (ไม่บังคับ):
//   - LINE_GROUP_ID            = (เว้นว่างได้ เพื่อให้ใช้ค่า Secret บน Worker เป็นหลัก)
//   - LINE_NOTIFY_ENABLED      = "1" หรือ "0" (ค่าเริ่มต้นเปิดใช้งาน)
//   - LINE_SHOW_QUICK_REPLY    = "1" หรือ "0" (แสดงปุ่มชิปลัดใต้คำตอบ, ค่าเริ่มต้น "1")
//   - LINE_REPLY_ALL_IN_GROUP  = "1" หรือ "0" (เปิดเมื่ออยากให้บอทตอบทุกข้อความในกลุ่ม, ค่าเริ่มต้น "0")
// ==========================================

const LINE_CFG_ = {
  MAX_TEXT: 4800, // LINE จำกัด 5,000 ตัวอักษร/ข้อความ (กันขอบไว้ 200)
  MAX_ALT_TEXT: 380, // LINE จำกัด altText ของ Flex ไม่เกิน 400 ตัวอักษร
  MAX_FLEX_BYTES: 28000, // LINE จำกัดขนาด bubble ~30 KB (กันขอบไว้ 2 KB)
  MAX_MESSAGES: 5, // LINE จำกัด 5 message objects/request
  OVERDUE_DAYS: 7, // เกณฑ์ไฮไลต์สีส้มเมื่อยืมค้าง >= 7 วัน
  TZ: "Asia/Bangkok",
  DEDUP_TTL: 600, // กัน event ซ้ำจาก Webhook redelivery (10 นาที)
};

// ---------- Theme Palette ----------
const LINE_THEME_ = {
  DARK: "#0F172A",
  BLUE: "#1D4ED8",
  BLUE_BTN: "#2563EB",
  NAVY: "#1E3A8A",
  INDIGO: "#312E81",
  GREEN: "#15803D",
  AMBER: "#B45309",
  ORANGE: "#C2410C",
  RED: "#B91C1C",
  SLATE: "#475569",
  MUTED: "#64748B",
  LIGHT_MUTED: "#94A3B8",
  BORDER: "#E2E8F0",
  CARD_BG: "#F8FAFC",
  SOFT_BG: "#F1F5F9",
};

// ---------- Helpers ----------

function lineProps_() {
  const props = PropertiesService.getScriptProperties();
  const enabledRaw = String(props.getProperty("LINE_NOTIFY_ENABLED") || "1")
    .trim()
    .toLowerCase();
  const qrRaw = String(props.getProperty("LINE_SHOW_QUICK_REPLY") || "1")
    .trim()
    .toLowerCase();
  const replyAllRaw = String(
    props.getProperty("LINE_REPLY_ALL_IN_GROUP") || "0",
  )
    .trim()
    .toLowerCase();
  return {
    workerUrl: lineWorkerBase_(props.getProperty("LINE_WORKER_URL")),
    secret: String(props.getProperty("LINE_RELAY_SECRET") || "").trim(),
    groupId: String(props.getProperty("LINE_GROUP_ID") || "").trim(),
    enabled:
      enabledRaw !== "0" && enabledRaw !== "false" && enabledRaw !== "off",
    quickReply: qrRaw !== "0" && qrRaw !== "false" && qrRaw !== "off",
    replyAllInGroup:
      replyAllRaw === "1" || replyAllRaw === "true" || replyAllRaw === "on",
  };
}

function lineWorkerBase_(url) {
  return String(url || "")
    .trim()
    .replace(/\/+(webhook|notify|reply)\/?$/i, "")
    .replace(/\/+$/, "");
}

function lineSafeEqual_(a, b) {
  const s1 = String(a || "");
  const s2 = String(b || "");
  if (s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

function lineTruncate_(text, maxLen) {
  const s = String(text || "");
  const limit = maxLen || LINE_CFG_.MAX_TEXT;
  if (s.length <= limit) return s;
  return s.slice(0, limit - 30) + "\n...(ตัดข้อความที่เกิน)";
}

function lineAltText_(text) {
  const clean =
    String(text || "")
      .replace(/\s+/g, " ")
      .trim() || "แจ้งเตือน BTT-Tools";
  if (clean.length <= LINE_CFG_.MAX_ALT_TEXT) return clean;
  return clean.slice(0, LINE_CFG_.MAX_ALT_TEXT - 3) + "...";
}

function lineJsonBytes_(obj) {
  try {
    return Utilities.newBlob(JSON.stringify(obj)).getBytes().length;
  } catch (e) {
    return JSON.stringify(obj).length * 2;
  }
}

function lineToNum_(v) {
  if (typeof v === "number") return isFinite(v) ? v : 0;
  const n = Number(
    String(v || "")
      .replace(/,/g, "")
      .trim(),
  );
  return isFinite(n) ? n : 0;
}

function lineParseDateObj_(val) {
  if (!val) return null;
  if (
    Object.prototype.toString.call(val) === "[object Date]" &&
    !isNaN(val.getTime())
  ) {
    return val;
  }
  const s = String(val).trim();
  const m = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/.exec(s);
  if (m) {
    let y = parseInt(m[3], 10);
    if (y > 2400) y -= 543; // พ.ศ. -> ค.ศ.
    const mo = parseInt(m[2], 10) - 1;
    const d = parseInt(m[1], 10);
    const dt = new Date(y, mo, d, 12, 0, 0);
    return isNaN(dt.getTime()) ? null : dt;
  }
  const iso = new Date(s);
  return isNaN(iso.getTime()) ? null : iso;
}

function lineFormatDate_(val) {
  if (!val) return "-";
  const dt = lineParseDateObj_(val);
  if (dt) return Utilities.formatDate(dt, LINE_CFG_.TZ, "dd/MM/yyyy");
  return String(val).trim() || "-";
}

function lineFormatDateShort_(val) {
  const dt = lineParseDateObj_(val);
  if (!dt) return String(val || "").trim() || "-";
  const nowYear = Utilities.formatDate(new Date(), LINE_CFG_.TZ, "yyyy");
  const yr = Utilities.formatDate(dt, LINE_CFG_.TZ, "yyyy");
  return Utilities.formatDate(
    dt,
    LINE_CFG_.TZ,
    yr === nowYear ? "dd/MM" : "dd/MM/yy",
  );
}

function lineDaysAgo_(val) {
  const dt = lineParseDateObj_(val);
  if (!dt) return null;
  const nowStr = Utilities.formatDate(new Date(), LINE_CFG_.TZ, "yyyy-MM-dd");
  const dtStr = Utilities.formatDate(dt, LINE_CFG_.TZ, "yyyy-MM-dd");
  const p1 = nowStr.split("-").map(Number);
  const p2 = dtStr.split("-").map(Number);
  const diff = Math.round(
    (Date.UTC(p1[0], p1[1] - 1, p1[2]) - Date.UTC(p2[0], p2[1] - 1, p2[2])) /
      86400000,
  );
  return diff >= 0 ? diff : 0;
}

function lineDaysLabel_(days) {
  if (days === null || days === undefined) return "";
  if (days === 0) return "วันนี้";
  if (days === 1) return "1 วัน";
  return days + " วัน";
}

function lineNowText_() {
  return Utilities.formatDate(new Date(), LINE_CFG_.TZ, "dd/MM/yyyy HH:mm");
}

/** ตัดคำซ้ำระหว่างชื่อโครงการกับสถานที่ เช่น "E-gat แม่เมาะ" + "แม่เมาะ" -> "E-gat แม่เมาะ" */
function lineCleanSiteText_(project, place) {
  const p = String(project || "")
    .replace(/^'/, "")
    .trim();
  const l = String(place || "")
    .replace(/^'/, "")
    .trim();
  const pOk = p && p !== "-";
  const lOk = l && l !== "-";
  if (!pOk && !lOk) return "";
  if (pOk && !lOk) return p;
  if (!pOk && lOk) return l;

  const pNorm = p.toLowerCase().replace(/[\s\-_]+/g, "");
  const lNorm = l.toLowerCase().replace(/[\s\-_]+/g, "");
  if (pNorm === lNorm || pNorm.indexOf(lNorm) >= 0) return p;
  if (lNorm.indexOf(pNorm) >= 0) return l;
  return p + " · " + l;
}

function lineSafeImgUrl_(rawVal) {
  const raw = String(rawVal || "").trim();
  if (!raw) return "";
  const first = raw.split(",")[0].trim();
  if (/^https:\/\/[^\s]+\.(?:jpg|jpeg|png|webp)(?:\?[^\s]*)?$/i.test(first)) {
    return first;
  }
  return "";
}

function lineAppUrl_() {
  let url = "";
  if (typeof appUrl_ === "function") {
    url = appUrl_();
  } else if (typeof CONFIG !== "undefined" && CONFIG.APP_URL) {
    url = CONFIG.APP_URL;
  } else {
    url = ScriptApp.getService().getUrl() || "";
  }
  if (!url) return "";
  return url + (url.indexOf("?") >= 0 ? "&" : "?") + "openExternalBrowser=1";
}

function lineGetSS_() {
  if (typeof getSS_ === "function") return getSS_();
  return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function lineAssetNameMap_() {
  const col = CONFIG.COL;
  const ss = lineGetSS_();
  const sh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;

  const needCols = Math.max(col.ID, col.NAME) + 1;
  const rows = sh
    .getRange(2, 1, sh.getLastRow() - 1, needCols)
    .getDisplayValues();
  for (let i = 0; i < rows.length; i++) {
    const id = String(rows[i][col.ID] || "").trim();
    const nm = String(rows[i][col.NAME] || "").trim();
    if (id) {
      map[id] = nm;
      map[id.toUpperCase()] = nm;
    }
  }
  return map;
}

/** ตรวจรหัสกล่องจากเซลล์ในชีต (เข้มงวดเฉพาะรูปแบบ TOBOX-n) */
function lineNormBoxCell_(val) {
  if (typeof normBox_ === "function") return normBox_(val) || "";
  const s = String(val || "")
    .trim()
    .toUpperCase();
  if (!s || s === "-") return "";
  const m = /^TOBOX-0*(\d+)$/.exec(s);
  return m ? "TOBOX-" + parseInt(m[1], 10) : "";
}

/** แปลงรหัสกล่องที่ผู้ใช้พิมพ์ใน LINE (รองรับทั้ง "TOBOX-1", "tobox 01", "1") */
function lineParseBoxInput_(val) {
  const s = String(val || "")
    .trim()
    .toUpperCase();
  if (!s || s === "-") return null;
  const m = /^(?:TOBOX[-_\s]*)?0*(\d+)$/.exec(s);
  if (!m) return null;
  const num = parseInt(m[1], 10);
  return num > 0 ? "TOBOX-" + num : null;
}

function lineNormalizeMessages_(text, messages) {
  if (Array.isArray(messages) && messages.length) {
    return messages.slice(0, LINE_CFG_.MAX_MESSAGES).map(function (m) {
      if (m && m.type === "text") {
        return {
          type: "text",
          text: lineTruncate_(m.text, LINE_CFG_.MAX_TEXT),
        };
      }
      return m;
    });
  }
  return [{ type: "text", text: lineTruncate_(text, LINE_CFG_.MAX_TEXT) }];
}

// ---------- Flex UI Primitives (Modern SaaS Card Style) ----------

function lineTxt_(val, opts) {
  const o = opts || {};
  const t = String(val === null || val === undefined ? "" : val).trim() || "-";
  const node = { type: "text", text: t };
  if (o.size) node.size = o.size;
  if (o.weight) node.weight = o.weight;
  if (o.color) node.color = o.color;
  if (o.wrap) node.wrap = true;
  if (o.align) node.align = o.align;
  if (typeof o.flex === "number") node.flex = o.flex;
  if (o.margin) node.margin = o.margin;
  if (o.maxLines) node.maxLines = o.maxLines;
  if (o.gravity) node.gravity = o.gravity;
  return node;
}

function linePill_(text, bgColor, textColor) {
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: bgColor,
    cornerRadius: "99px",
    paddingTop: "2px",
    paddingBottom: "2px",
    paddingStart: "8px",
    paddingEnd: "8px",
    flex: 0,
    alignItems: "center",
    justifyContent: "center",
    contents: [
      lineTxt_(text, { size: "xxs", weight: "bold", color: textColor }),
    ],
  };
}

function lineProgressBar_(ratio, fillColor, emptyBg) {
  const pct = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100)));
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: pct > 0 ? "#E2E8F0" : emptyBg || "#FEE2E2",
    height: "5px",
    cornerRadius: "99px",
    margin: "xs",
    contents:
      pct > 0
        ? [
            {
              type: "box",
              layout: "vertical",
              backgroundColor: fillColor,
              width: Math.max(pct, 6) + "%",
              height: "5px",
              cornerRadius: "99px",
              contents: [],
            },
          ]
        : [],
  };
}

function lineBtnMsg_(label, text, style, flex, color) {
  const lbl =
    String(label || "")
      .trim()
      .slice(0, 20) || "ตกลง";
  const btn = {
    type: "button",
    style: style || "secondary",
    height: "sm",
    action: {
      type: "message",
      label: lbl,
      text: String(text || lbl).slice(0, 300),
    },
  };
  if (color) btn.color = color;
  if (typeof flex === "number") btn.flex = flex;
  return btn;
}

function lineBtnUri_(label, uri, style, flex, color) {
  const u = String(uri || "").trim();
  if (!/^https?:\/\//i.test(u) || u.length > 1000) return null;
  const lbl =
    String(label || "")
      .trim()
      .slice(0, 20) || "เปิดแอป";
  const btn = {
    type: "button",
    style: style || "primary",
    height: "sm",
    action: { type: "uri", label: lbl, uri: u },
  };
  if (color) btn.color = color;
  if (typeof flex === "number") btn.flex = flex;
  return btn;
}

function lineSep_(margin) {
  return {
    type: "separator",
    margin: margin || "sm",
    color: LINE_THEME_.BORDER,
  };
}

function lineItemCard_(contents, bgColor, borderColor) {
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: bgColor || LINE_THEME_.CARD_BG,
    borderColor: borderColor || LINE_THEME_.BORDER,
    borderWidth: "1px",
    cornerRadius: "10px",
    paddingAll: "10px",
    spacing: "xs",
    contents: contents,
  };
}

function lineCardHeader_(
  bgColor,
  title,
  rightPillText,
  subtitle,
  pillBg,
  pillColor,
) {
  const topRow = {
    type: "box",
    layout: "horizontal",
    alignItems: "center",
    spacing: "sm",
    contents: [
      lineTxt_(title, {
        size: "md",
        weight: "bold",
        color: "#FFFFFF",
        wrap: true,
        flex: 1,
      }),
    ],
  };
  if (rightPillText) {
    topRow.contents.push(
      linePill_(rightPillText, pillBg || "#FFFFFF33", pillColor || "#FFFFFF"),
    );
  }
  const contents = [topRow];
  if (subtitle) {
    contents.push(
      lineTxt_(subtitle, {
        size: "xs",
        color: "#F1F5F9",
        wrap: true,
        margin: "xs",
      }),
    );
  }
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: bgColor,
    paddingAll: "14px",
    contents: contents,
  };
}

function lineCardFooter_(rows) {
  const valid = (rows || []).filter(Boolean);
  if (!valid.length) return null;
  return {
    type: "box",
    layout: "vertical",
    spacing: "sm",
    paddingAll: "12px",
    paddingTop: "10px",
    contents: valid,
  };
}

function lineWrapFlex_(altText, header, bodyContents, footer, heroUrl) {
  const bubble = {
    type: "bubble",
    size: "mega",
    header: header,
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      paddingAll: "14px",
      contents: bodyContents.length
        ? bodyContents
        : [lineTxt_("-", { size: "sm", color: LINE_THEME_.MUTED })],
    },
  };
  if (heroUrl) {
    bubble.hero = {
      type: "image",
      url: heroUrl,
      size: "full",
      aspectRatio: "20:13",
      aspectMode: "cover",
      backgroundColor: "#F1F5F9",
    };
  }
  if (footer) bubble.footer = footer;
  return {
    type: "flex",
    altText: lineAltText_(altText),
    contents: bubble,
  };
}

function lineKvRow_(label, value, valueColor) {
  return {
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      lineTxt_(label, { size: "xs", color: LINE_THEME_.MUTED, flex: 0 }),
      lineTxt_(value, {
        size: "xs",
        weight: "bold",
        color: valueColor || LINE_THEME_.DARK,
        wrap: true,
        flex: 1,
        align: "end",
      }),
    ],
  };
}

function lineKpiCell_(bg, numColor, value, label, actionText) {
  const cell = {
    type: "box",
    layout: "vertical",
    flex: 1,
    backgroundColor: bg,
    cornerRadius: "10px",
    paddingTop: "10px",
    paddingBottom: "8px",
    paddingStart: "6px",
    paddingEnd: "6px",
    alignItems: "center",
    contents: [
      lineTxt_(String(value), {
        size: "xl",
        weight: "bold",
        color: numColor,
        align: "center",
      }),
      lineTxt_(label, {
        size: "xxs",
        weight: "bold",
        color: "#475569",
        align: "center",
        margin: "xs",
      }),
    ],
  };
  if (actionText) {
    cell.action = {
      type: "message",
      label: String(label).slice(0, 20),
      text: actionText,
    };
  }
  return cell;
}

function lineQrMsg_(label, text) {
  return {
    type: "action",
    action: {
      type: "message",
      label: String(label || "").slice(0, 20),
      text: String(text || label).slice(0, 300),
    },
  };
}

function lineDefaultQuickReplies_() {
  const items = [
    lineQrMsg_("📊 สรุปวันนี้", "!สรุป"),
    lineQrMsg_("📋 ยืมอยู่", "!ยืม"),
    lineQrMsg_("⏰ เกิน 7 วัน", "!ค้าง"),
    lineQrMsg_("🚨 หาย/ลืม", "!หาย"),
    lineQrMsg_("⚠️ ใกล้หมด", "!หมด"),
    lineQrMsg_("📦 กล่อง 1", "!กล่อง 1"),
    lineQrMsg_("🧭 เมนู", "!ช่วย"),
  ];
  return items;
}

function lineAttachQuickReply_(msgs, quickItems) {
  if (!Array.isArray(msgs) || !msgs.length) return msgs;
  const list =
    Array.isArray(quickItems) && quickItems.length
      ? quickItems.slice(0, 13)
      : null;
  if (!list) return msgs;
  const cloned = msgs.slice();
  const last = Object.assign({}, cloned[cloned.length - 1], {
    quickReply: { items: list },
  });
  cloned[cloned.length - 1] = last;
  return cloned;
}

// ---------- Core Push & Reply ----------

function linePostWorker_(path, payload) {
  const cfg = lineProps_();
  if (!cfg.workerUrl || !cfg.secret) {
    return {
      ok: false,
      status: 0,
      error: "Missing LINE_WORKER_URL or LINE_RELAY_SECRET",
    };
  }

  try {
    const res = UrlFetchApp.fetch(cfg.workerUrl + path, {
      method: "post",
      contentType: "application/json",
      headers: { "x-relay-secret": cfg.secret },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    const body = res.getContentText();

    if (code === 400) {
      Logger.log("LINE Worker 400 (" + path + "): " + body);
    } else if (code === 401) {
      Logger.log(
        "LINE Worker 401: LINE_RELAY_SECRET ไม่ตรงกับ RELAY_SECRET บน Cloudflare",
      );
    } else if (code === 404) {
      Logger.log(
        "LINE Worker 404: ไม่พบ route " +
          path +
          " (ถ้าเป็น /reply ต้องเพิ่ม route นี้ใน worker.js ก่อน)",
      );
    } else if (code === 429) {
      Logger.log("LINE 429: โควตาข้อความรายเดือนเต็มแล้ว -> " + body);
    }

    return { ok: code >= 200 && code < 300, status: code, body: body };
  } catch (err) {
    Logger.log("LINE Worker fetch error (" + path + "): " + err);
    return { ok: false, status: 0, error: String(err) };
  }
}

/** ส่งข้อความ Push เข้ากลุ่ม (หรือระบุ userId/groupId เอง) */
function sendLineGroupNotify_(text, messages, to) {
  const cfg = lineProps_();
  if (!cfg.enabled) {
    return {
      ok: false,
      status: 0,
      skipped: true,
      error: "LINE_NOTIFY_ENABLED is off",
    };
  }
  const msgs = lineNormalizeMessages_(text, messages);
  const payload = { messages: msgs };
  const target = String(to || cfg.groupId || "").trim();
  if (target) payload.to = target;
  return linePostWorker_("/notify", payload);
}

/** ตอบกลับผ่าน Reply API (ไม่หักโควตา Push) พร้อมแนบปุ่ม Quick Reply อัตโนมัติ */
function sendLineReply_(replyToken, text, messages, quickReplyItems) {
  if (!replyToken) {
    return { ok: false, status: 0, error: "Missing replyToken" };
  }
  const cfg = lineProps_();
  let msgs = lineNormalizeMessages_(text, messages);
  if (cfg.quickReply) {
    msgs = lineAttachQuickReply_(
      msgs,
      quickReplyItems || lineDefaultQuickReplies_(),
    );
  }
  return linePostWorker_("/reply", { replyToken: replyToken, messages: msgs });
}

/** ส่ง Flex Card พร้อม fallback เป็นข้อความธรรมดาหากขนาดเกินหรือ LINE ปฏิเสธ HTTP 400 */
function lineSendFlexOrText_(
  isReply,
  targetOrToken,
  flexMsg,
  fallbackText,
  quickReplyItems,
) {
  const flexBytes = flexMsg ? lineJsonBytes_(flexMsg) : 999999;
  const useFlex = flexMsg && flexBytes <= LINE_CFG_.MAX_FLEX_BYTES;
  if (!useFlex && flexMsg) {
    Logger.log(
      "Flex too large (" + flexBytes + " bytes) -> fallback to clean text",
    );
  }
  if (useFlex) {
    const res = isReply
      ? sendLineReply_(targetOrToken, "", [flexMsg], quickReplyItems)
      : sendLineGroupNotify_("", [flexMsg], targetOrToken);
    if (res.ok || res.skipped || res.status !== 400) return res;
    Logger.log("Flex rejected (400) -> fallback to clean text");
  }
  return isReply
    ? sendLineReply_(targetOrToken, fallbackText, null, quickReplyItems)
    : sendLineGroupNotify_(fallbackText, null, targetOrToken);
}

// ---------- Data Builders ----------

function lineBuildLowStockData_() {
  const col = CONFIG.COL;
  const ss = lineGetSS_();
  const sh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  if (!sh || sh.getLastRow() < 2) {
    return { emptySheet: true, count: 0, items: [] };
  }

  const rows = sh
    .getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn())
    .getValues();
  const lows = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const id = String(r[col.ID] || "").trim();
    const name = String(r[col.NAME] || "").trim();
    if (!id && !name) continue;

    const min = lineToNum_(r[col.MIN]);
    if (min <= 0) continue;

    const total =
      r[col.TOTAL] !== "" && r[col.TOTAL] !== null && r[col.TOTAL] !== undefined
        ? lineToNum_(r[col.TOTAL])
        : lineToNum_(r[col.BTT]) + lineToNum_(r[col.TKE]);

    if (total <= min) {
      lows.push({
        id: id || "-",
        name: name || id || "-",
        total: total,
        min: min,
        loc: String(r[col.LOC] || "")
          .replace(/^'/, "")
          .trim(),
        diff: total - min,
      });
    }
  }
  lows.sort(function (a, b) {
    return a.diff - b.diff || a.total - b.total;
  });
  return { emptySheet: false, count: lows.length, items: lows };
}

function lineBuildActiveBorrowsData_(onlyFlagged, onlyOverdue) {
  const ss = lineGetSS_();
  const sh = ss.getSheetByName(CONFIG.SHEETS.BORROW);
  if (!sh || sh.getLastRow() < 2) {
    return {
      count: 0,
      items: [],
      lostCnt: 0,
      leftCnt: 0,
      legacyMissCnt: 0,
      overdueCnt: 0,
    };
  }

  const nameMap = lineAssetNameMap_();
  // BorrowData: 0 ลำดับ, 1 รหัส, 2 โครงการ, 3 จำนวน, 4 วันที่เบิก, 5 วันที่คืน,
  // 6 ผู้เบิก, 7 สถานที่, 8 สถานะ, 13 รหัสกล่อง (N), 14 ประเภทการเบิก (O)
  const rows = sh
    .getRange(2, 1, sh.getLastRow() - 1, Math.max(9, sh.getLastColumn()))
    .getValues();
  const active = [];
  let lostCnt = 0;
  let leftCnt = 0;
  let legacyMissCnt = 0;
  let overdueCnt = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const code = String(r[1] || "").trim();
    const project = String(r[2] || "").trim();
    const borrower = String(r[6] || "").trim();
    if (!code && !project && !borrower) continue;

    const status = String(r[8] || "").trim();
    if (status.indexOf("คืนแล้ว") >= 0 || status.indexOf("ยกเลิก") >= 0)
      continue;

    const retDate = String(r[5] || "").trim();
    const hasReturnDate = retDate !== "" && retDate !== "-";
    const isBorrowing =
      status.indexOf("ยืม") >= 0 ||
      status.indexOf("บางส่วน") >= 0 ||
      status.indexOf("ค้าง") >= 0 ||
      (status === "" && !hasReturnDate);
    if (!isBorrowing) continue;

    const box = lineNormBoxCell_(r[13]) || String(r[13] || "").trim();
    const mode = String(r[14] || "").trim() || (box ? "ยกกล่อง" : "เดี่ยว");
    const isLost = !!box && mode === "สงสัยสูญหาย";
    const isLeft = !!box && mode === "ลืมไว้หน้างาน";
    const isLegacyMissing = !!box && mode === "ค้างคืนจากกล่อง";
    const isFlagged = isLost || isLeft || isLegacyMissing;

    const days = lineDaysAgo_(r[4]);
    const isOverdue = days !== null && days >= LINE_CFG_.OVERDUE_DAYS;

    if (onlyFlagged && !isFlagged) continue;
    if (onlyOverdue && !isOverdue) continue;

    if (isLost) lostCnt++;
    else if (isLeft) leftCnt++;
    else if (isLegacyMissing) legacyMissCnt++;
    if (isOverdue) overdueCnt++;

    const site = lineCleanSiteText_(project, r[7]);
    active.push({
      code: code || "-",
      name: nameMap[code] || nameMap[code.toUpperCase()] || "",
      qty: lineToNum_(r[3]) || 1,
      date: lineFormatDate_(r[4]),
      shortDate: lineFormatDateShort_(r[4]),
      days: days,
      isOverdue: isOverdue,
      borrower: borrower || "ไม่ระบุ",
      site: site,
      box: box,
      mode: mode,
      isLost: isLost,
      isLeft: isLeft,
      isLegacyMissing: isLegacyMissing,
      isFlagged: isFlagged,
    });
  }

  const modeRank = function (it) {
    if (onlyOverdue) return 0; // โหมดค้างนานเรียงตามจำนวนวันเก่าสุดก่อน
    if (it.isLost) return 0;
    if (it.isLegacyMissing) return 1;
    if (it.isLeft) return 2;
    return 3;
  };
  active.sort(function (a, b) {
    const rDiff = modeRank(a) - modeRank(b);
    if (rDiff !== 0) return rDiff;
    const da = a.days === null ? -1 : a.days;
    const db = b.days === null ? -1 : b.days;
    return db - da;
  });

  return {
    count: active.length,
    items: active,
    lostCnt: lostCnt,
    leftCnt: leftCnt,
    legacyMissCnt: legacyMissCnt,
    overdueCnt: overdueCnt,
  };
}

function lineBuildBoxData_(boxInput) {
  const want = lineParseBoxInput_(boxInput);
  if (!want) {
    return {
      ok: false,
      error: "รูปแบบรหัสกล่องไม่ถูกต้อง เช่น !กล่อง 1 หรือ !กล่อง TOBOX-1",
    };
  }

  const col = CONFIG.COL;
  const boxCol = typeof col.BOX === "number" ? col.BOX : 16;
  const ss = lineGetSS_();
  const aSh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  const bSh = ss.getSheetByName(CONFIG.SHEETS.BORROW);

  const codeSet = {};
  const items = [];
  if (aSh && aSh.getLastRow() >= 2) {
    const aRows = aSh
      .getRange(2, 1, aSh.getLastRow() - 1, aSh.getLastColumn())
      .getDisplayValues();
    for (let i = 0; i < aRows.length; i++) {
      const r = aRows[i];
      if (lineNormBoxCell_(r[boxCol]) === want) {
        const id = String(r[col.ID] || "").trim();
        if (id) codeSet[id.toUpperCase()] = true;
        items.push({
          id: id || "-",
          name: String(r[col.NAME] || "").trim() || id || "-",
          loc:
            String(r[col.LOC] || "")
              .replace(/^'/, "")
              .trim() || "-",
          status: String(r[col.STATUS] || "").trim() || "ไม่ระบุ",
        });
      }
    }
  }

  const outs = [];
  const outByCode = {};
  let lostCnt = 0;
  let leftCnt = 0;
  let legacyMissCnt = 0;

  if (bSh && bSh.getLastRow() >= 2) {
    const bRows = bSh
      .getRange(2, 1, bSh.getLastRow() - 1, Math.max(9, bSh.getLastColumn()))
      .getValues();
    for (let i = 0; i < bRows.length; i++) {
      const r = bRows[i];
      const status = String(r[8] || "").trim();
      if (status.indexOf("คืนแล้ว") >= 0 || status.indexOf("ยกเลิก") >= 0)
        continue;

      const retDate = String(r[5] || "").trim();
      const hasReturnDate = retDate !== "" && retDate !== "-";
      const isBorrowing =
        status.indexOf("ยืม") >= 0 ||
        status.indexOf("บางส่วน") >= 0 ||
        status.indexOf("ค้าง") >= 0 ||
        (status === "" && !hasReturnDate);
      if (!isBorrowing) continue;

      const code = String(r[1] || "").trim();
      const codeUp = code.toUpperCase();
      const boxNorm = lineNormBoxCell_(r[13]);
      if (boxNorm !== want && !codeSet[codeUp]) continue;

      const mode =
        String(r[14] || "").trim() || (boxNorm ? "ยกกล่อง" : "เดี่ยว");
      if (mode === "สงสัยสูญหาย") lostCnt++;
      else if (mode === "ลืมไว้หน้างาน") leftCnt++;
      else if (mode === "ค้างคืนจากกล่อง") legacyMissCnt++;

      const rec = {
        code: code || "-",
        borrower: String(r[6] || "").trim() || "-",
        site: lineCleanSiteText_(r[2], r[7]) || "-",
        shortDate: lineFormatDateShort_(r[4]),
        days: lineDaysAgo_(r[4]),
        mode: mode,
      };
      outs.push(rec);
      (outByCode[codeUp] = outByCode[codeUp] || []).push(rec);
    }
  }

  if (!items.length && !outs.length) {
    return {
      ok: false,
      notFound: true,
      want: want,
      error: "ไม่พบกล่อง " + want + " ในระบบ",
    };
  }

  const itemRank = function (it) {
    const bList = outByCode[it.id.toUpperCase()] || [];
    if (bList.length) {
      if (
        bList.some(function (x) {
          return x.mode === "สงสัยสูญหาย";
        })
      )
        return 0;
      if (
        bList.some(function (x) {
          return x.mode === "ค้างคืนจากกล่อง";
        })
      )
        return 1;
      if (
        bList.some(function (x) {
          return x.mode === "ลืมไว้หน้างาน";
        })
      )
        return 2;
      return 3;
    }
    return it.status === "พร้อมใช้งาน" ? 5 : 4;
  };
  items.sort(function (a, b) {
    return itemRank(a) - itemRank(b);
  });

  const notReadyCnt = items.filter(function (it) {
    return !outByCode[it.id.toUpperCase()] && it.status !== "พร้อมใช้งาน";
  }).length;
  const orphanOuts = outs.filter(function (o) {
    return !codeSet[o.code.toUpperCase()];
  });

  return {
    ok: true,
    want: want,
    items: items,
    outs: outs,
    outByCode: outByCode,
    orphanOuts: orphanOuts,
    lostCnt: lostCnt,
    leftCnt: leftCnt,
    legacyMissCnt: legacyMissCnt,
    notReadyCnt: notReadyCnt,
  };
}

/** ตัดคำถามภาษาพูดให้เหลือเฉพาะชื่อ/รหัสอุปกรณ์ที่จะนำไปค้นในชีต */
function lineExtractSearchQuery_(text) {
  let s = String(text || "").trim();
  if (!s) return "";

  // ถ้ามีรหัสอุปกรณ์มาตรฐานในประโยค ให้ดึงรหัสนั้นออกมาเป็นอันดับแรก
  const codeM =
    /(?:btt[-_\s]?)?(?:tobox|eq|ma|new)[-_\s]?\d{1,5}|(?:btt[-_\s]?)?(?:to[-_]\d{1,5}|to\s?\d{2,5})/i.exec(
      s,
    );
  if (codeM) return codeM[0].trim();

  // ล้างคำสั่งนำหน้า
  s = s
    .replace(
      /^(?:!หา|\/find|!ค้น|!เช็ก|!เช็ค|ค้นหา|เช็กให้หน่อย|เช็คให้หน่อย|เช็ก|เช็ค|ขอดู|ดูให้หน่อย|อยากรู้|ถามหน่อย|ช่วยเช็ก|ช่วยเช็ค|ช่วยดู|ช่วยหา|หา|ขอทราบ|ตอนนี้)\s*/i,
      "",
    )
    .trim();

  // ล้างคำลงท้าย/คำถามวนซ้ำ 2 รอบ เช่น "มีประแจไหมครับ" -> "ประแจ"
  for (let pass = 0; pass < 2; pass++) {
    s = s
      .replace(
        /\s*(?:ครับ|ค่ะ|คะ|จ้า|จ๊ะ|นะ|อะ|อ่ะ|หน่อย|ด้วย|เถอะ|ที|พี่|น้อง|[\?!.,]+)+\s*$/i,
        "",
      )
      .trim();
    s = s
      .replace(
        /\s*(?:มีอยู่|ยังเหลือ|ยังมี|เหลืออยู่|อยู่กับใคร|ใครเอาไป|ใครยืม|ใครถือ|อยู่กล่องไหน|กล่องไหน|อยู่ที่ไหน|อยู่ไหน|ที่ไหน|อยู่ตรงไหน|เก็บไว้ไหน|เก็บอยู่ไหน|เหลือไหม|เหลือมั้ย|เหลือมั๊ย|เหลือปะ|เหลือป่าว|ว่างไหม|ว่างมั้ย|ว่างมั๊ย|ว่างปะ|ว่างป่าว|ครบไหม|ครบมั้ย|ครบยัง|พร้อมใช้ไหม|พร้อมไหม|พร้อมมั้ย|มีไหม|มีมั้ย|มีมั๊ย|มีปะ|มีป่าว|มีเปล่า|หรือยัง|รึยัง|แล้วยัง|หรือเปล่า|รึเปล่า|ไหม|มั้ย|มั๊ย|มั่ง|มั้ง|ป่าว|ปะ|เปล่า|กี่ตัว|กี่อัน|กี่ชิ้น|กี่ชุด|กี่เครื่อง|บ้าง|เหลือ|ว่าง)\s*$/i,
        "",
      )
      .trim();
  }

  // ตัด "มี" / "เหลือ" นำหน้า เฉพาะกรณีไม่ไปตัดคำว่า "มีด" และเหลือข้อความอย่างน้อย 2 ตัว
  const leadStripped = s
    .replace(/^(?:มี(?!ด)|เหลือ|ดู|หา|ของ|สต็อก|สต๊อก|stock)\s*/i, "")
    .trim();
  if (leadStripped.length >= 2) s = leadStripped;

  return s.replace(/\s+/g, " ").trim();
}

/** ค้นหาเครื่องมือจากชีต Asset + เทียบผู้ยืมจริงใน BorrowData (0 โควตา AI) */
function lineSearchAssetsData_(rawQuery) {
  const query = lineExtractSearchQuery_(rawQuery);
  if (!query || query.length < 2)
    return { query: query, totalMatched: 0, items: [] };

  const qNorm = lineSmartNorm_(query);
  const qCompact = qNorm.replace(/[\s\-_]+/g, "");
  const tokens = qNorm.split(/[\s,\/]+/).filter(function (t) {
    return t.length >= 2;
  });
  if (!tokens.length) tokens.push(qNorm);

  // คำกว้างเกินไป ปล่อยให้คำสั่งลัดหรือ AI จัดการ
  const genericWords = {
    เครื่องมือ: true,
    อุปกรณ์: true,
    ของ: true,
    ทั้งหมด: true,
    กล่อง: true,
    อะไร: true,
    ใคร: true,
    มี: true,
    เหลือ: true,
    สต็อก: true,
    สต๊อก: true,
    stock: true,
  };
  if (tokens.length === 1 && genericWords[tokens[0]]) {
    return { query: query, totalMatched: 0, items: [] };
  }

  const col = CONFIG.COL;
  const boxCol = typeof col.BOX === "number" ? col.BOX : 16;
  const remarkCol = typeof col.REMARK === "number" ? col.REMARK : -1;
  const imgCol = typeof col.IMG === "number" ? col.IMG : -1;
  const ss = lineGetSS_();
  const aSh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  if (!aSh || aSh.getLastRow() < 2)
    return { query: query, totalMatched: 0, items: [] };

  const borrowData = lineBuildActiveBorrowsData_(false);
  const borrowsByCode = {};
  borrowData.items.forEach(function (b) {
    const k = String(b.code || "").toUpperCase();
    (borrowsByCode[k] = borrowsByCode[k] || []).push(b);
  });

  const maxCol = Math.min(
    aSh.getLastColumn(),
    Math.max(
      col.ID,
      col.NAME,
      col.CAT,
      col.LOC,
      col.MIN,
      col.BTT,
      col.TKE,
      col.TOTAL,
      col.STATUS,
      boxCol,
      remarkCol,
      imgCol,
    ) + 1,
  );
  const aRows = aSh
    .getRange(2, 1, aSh.getLastRow() - 1, maxCol)
    .getDisplayValues();
  const matches = [];

  for (let i = 0; i < aRows.length; i++) {
    const r = aRows[i];
    const id = String(r[col.ID] || "").trim();
    const name = String(r[col.NAME] || "").trim();
    if (!id && !name) continue;

    const cat = String(r[col.CAT] || "").trim();
    const loc = String(r[col.LOC] || "")
      .replace(/^'/, "")
      .trim();
    const box = boxCol < maxCol ? lineNormBoxCell_(r[boxCol]) : "";
    const remark =
      remarkCol >= 0 && remarkCol < maxCol
        ? String(r[remarkCol] || "").trim()
        : "";
    const imgUrl =
      imgCol >= 0 && imgCol < maxCol ? lineSafeImgUrl_(r[imgCol]) : "";

    const idCompact = lineSmartNorm_(id).replace(/[\s\-_]+/g, "");
    const nameNorm = lineSmartNorm_(name);
    const catNorm = lineSmartNorm_(cat);
    const locNorm = lineSmartNorm_(loc);
    const boxCompact = lineSmartNorm_(box).replace(/[\s\-_]+/g, "");
    const remarkNorm = lineSmartNorm_(remark);

    let score = 0;
    let exactId = false;

    if (qCompact.length >= 3 && idCompact && idCompact === qCompact) {
      score += 200;
      exactId = true;
    } else if (
      qCompact.length >= 4 &&
      idCompact &&
      idCompact.indexOf(qCompact) >= 0
    ) {
      score += 110;
    } else if (qCompact.length >= 4 && boxCompact && boxCompact === qCompact) {
      score += 90;
    }

    if (nameNorm && nameNorm.indexOf(qNorm) >= 0) score += 85;
    if (catNorm && catNorm.indexOf(qNorm) >= 0) score += 45;

    let hitTokens = 0;
    if (!exactId && tokens.length) {
      for (let t = 0; t < tokens.length; t++) {
        const tk = tokens[t];
        const tkComp = tk.replace(/[\s\-_]+/g, "");
        let hit = false;
        if (idCompact && tkComp && idCompact.indexOf(tkComp) >= 0) {
          score += 35;
          hit = true;
        } else if (nameNorm && nameNorm.indexOf(tk) >= 0) {
          score += 28;
          hit = true;
        } else if (catNorm && catNorm.indexOf(tk) >= 0) {
          score += 16;
          hit = true;
        } else if (remarkNorm && remarkNorm.indexOf(tk) >= 0) {
          score += 10;
          hit = true;
        } else if (locNorm && locNorm.indexOf(tk) >= 0) {
          score += 8;
          hit = true;
        }
        if (hit) hitTokens++;
      }
    }

    const tokenPass =
      exactId ||
      (tokens.length === 1 && score >= 45) ||
      (tokens.length === 2 && hitTokens === 2) ||
      (tokens.length >= 3 && hitTokens >= Math.ceil(tokens.length * 0.65));

    if (!tokenPass || score < 30) continue;

    const btt = lineToNum_(r[col.BTT]);
    const tke = lineToNum_(r[col.TKE]);
    const min = lineToNum_(r[col.MIN]);
    const total =
      r[col.TOTAL] !== "" && r[col.TOTAL] !== null && r[col.TOTAL] !== undefined
        ? lineToNum_(r[col.TOTAL])
        : btt + tke;
    const status = String(r[col.STATUS] || "").trim() || "ไม่ระบุ";
    const holds = borrowsByCode[id.toUpperCase()] || [];

    matches.push({
      id: id || "-",
      name: name || id || "-",
      cat: cat,
      loc: loc || "-",
      box: box,
      remark: remark,
      imgUrl: imgUrl,
      btt: btt,
      tke: tke,
      min: min,
      total: total,
      status: status,
      holds: holds,
      score: score,
      hasFlagged: holds.some(function (h) {
        return h.isFlagged;
      }),
    });
  }

  matches.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    if (a.hasFlagged !== b.hasFlagged) return a.hasFlagged ? -1 : 1;
    if (b.total !== a.total) return b.total - a.total;
    return a.name.localeCompare(b.name, "th");
  });

  const readyCnt = matches.filter(function (m) {
    return m.status === "พร้อมใช้งาน" && m.total > 0;
  }).length;
  const borrowedCnt = matches.filter(function (m) {
    return m.holds.length > 0;
  }).length;
  const lowCnt = matches.filter(function (m) {
    return m.min > 0 && m.total <= m.min;
  }).length;

  return {
    query: query,
    totalMatched: matches.length,
    readyCnt: readyCnt,
    borrowedCnt: borrowedCnt,
    lowCnt: lowCnt,
    items: matches,
  };
}

function lineBuildBorrowerData_(targetName) {
  const wantNorm = lineSmartNorm_(targetName)
    .replace(/^(?:นาย|นางสาว|น\.ส\.|นาง|คุณ|ช่าง|พี่|น้อง)\s*/, "")
    .trim();
  const rawNorm = lineSmartNorm_(targetName);
  const all = lineBuildActiveBorrowsData_(false);
  const matched = [];
  const nameCounts = {};

  all.items.forEach(function (b) {
    const bNorm = lineSmartNorm_(b.borrower);
    const bStripped = bNorm
      .replace(/^(?:นาย|นางสาว|น\.ส\.|นาง|คุณ|ช่าง|พี่|น้อง)\s*/, "")
      .trim();
    const isHit =
      bNorm === rawNorm ||
      (rawNorm.length >= 2 && bNorm.indexOf(rawNorm) >= 0) ||
      (wantNorm.length >= 2 && bStripped.indexOf(wantNorm) >= 0);
    if (isHit) {
      matched.push(b);
      nameCounts[b.borrower] = (nameCounts[b.borrower] || 0) + 1;
    }
  });

  // เลือกชื่อที่พบบ่อยสุดเป็นหัวการ์ด
  let displayName = targetName;
  let bestC = 0;
  Object.keys(nameCounts).forEach(function (nm) {
    if (nameCounts[nm] > bestC) {
      bestC = nameCounts[nm];
      displayName = nm;
    }
  });

  return {
    displayName: displayName,
    count: matched.length,
    lostCnt: matched.filter(function (x) {
      return x.isLost;
    }).length,
    leftCnt: matched.filter(function (x) {
      return x.isLeft;
    }).length,
    legacyMissCnt: matched.filter(function (x) {
      return x.isLegacyMissing;
    }).length,
    overdueCnt: matched.filter(function (x) {
      return x.isOverdue;
    }).length,
    items: matched,
  };
}

// ---------- Flex Card & Text Report Builders ----------

function lineBuildMenuMessage_(isWelcome) {
  const appUrl = lineAppUrl_();
  const textLines = [
    isWelcome ? "👋 ยินดีต้อนรับสู่ BTT-Tools Bot" : "🤖 ผู้ช่วย BTT-Tools",
    "──────────",
    "แตะปุ่มจากเมนู หรือพิมพ์ถามได้เลย เช่น",
    '• "ประแจมีไหม" / "TO-104"',
    '• "พี่โก้ถือไรอยู่"',
    '• "ตอนนี้ใครยืมอะไรอยู่?"',
    '• "กล่อง 1 ของครบไหม?"',
    '• "ตอกตะปูใช้อะไรดี"',
    "",
    "คำสั่งลัด (ตอบทันที ฟรีไม่ใช้ AI)",
    "• !สรุป — แดชบอร์ดภาพรวมวันนี้",
    "• !ยืม — รายการกำลังยืม",
    "• !ค้าง — ยืมนาน " + LINE_CFG_.OVERDUE_DAYS + "+ วัน",
    "• !หาย — สูญหาย / ลืมหน้างาน",
    "• !หมด — สต็อกต่ำกว่าเกณฑ์",
    "• !กล่อง 1 — เช็กของในกล่อง",
    "• !หา <ชื่อ> — เช็กสต็อก/ที่เก็บ",
    "• !คน <ชื่อ> — เช็กของที่คนนี้ถือ",
    "• !ลิงก์ — ลิงก์เข้าเว็บแอป",
  ];
  if (appUrl) textLines.push("", "เปิดแอป:\n" + appUrl);

  const header = lineCardHeader_(
    LINE_THEME_.DARK,
    isWelcome ? "👋 ยินดีต้อนรับ BTT-Tools" : "🤖 ผู้ช่วย BTT-Tools",
    isWelcome ? "พร้อมใช้งาน" : "เมนู",
    "แตะปุ่มดูทันที หรือพิมพ์ถามภาษาพูดได้เลย",
  );

  const body = [
    lineTxt_("⚡ เช็กข้อมูลสดจากชีต (ฟรี ไม่หัก AI)", {
      size: "xs",
      weight: "bold",
      color: LINE_THEME_.MUTED,
      wrap: true,
    }),
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      margin: "xs",
      contents: [
        lineBtnMsg_("📊 สรุปวันนี้", "!สรุป", "secondary", 1),
        lineBtnMsg_("📋 ยืมอยู่", "!ยืม", "secondary", 1),
      ],
    },
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: [
        lineBtnMsg_("⏰ เกิน 7 วัน", "!ค้าง", "secondary", 1),
        lineBtnMsg_("🚨 หาย / ลืม", "!หาย", "secondary", 1),
      ],
    },
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: [
        lineBtnMsg_("⚠️ ใกล้หมด", "!หมด", "secondary", 1),
        lineBtnMsg_("📦 กล่อง 1", "!กล่อง 1", "secondary", 1),
      ],
    },
    lineItemCard_(
      [
        lineTxt_("💬 พิมพ์ถามได้เลย (ไม่ต้องใส่ !)", {
          size: "xs",
          weight: "bold",
          color: LINE_THEME_.DARK,
          wrap: true,
        }),
        lineTxt_('• "ประแจมีไหม" · "TO-104" (เด้งการ์ดสต็อกทันที)', {
          size: "xs",
          color: "#334155",
          wrap: true,
        }),
        lineTxt_('• "พี่โก้ถือไรอยู่" (ดูของทั้งหมดที่ถืออยู่)', {
          size: "xs",
          color: "#334155",
          wrap: true,
        }),
        lineTxt_('• "กล่อง 2 ของครบไหม?"', {
          size: "xs",
          color: "#334155",
          wrap: true,
        }),
        lineTxt_('• "เจาะปูนใช้อะไรดี?" (AI ช่วยแนะนำเครื่องมือ)', {
          size: "xs",
          color: "#334155",
          wrap: true,
        }),
      ],
      LINE_THEME_.SOFT_BG,
      LINE_THEME_.BORDER,
    ),
    lineTxt_("💡 ในกลุ่มบอทจะช่วยตอบเฉพาะเรื่องเครื่องมือ ไม่กวนแชททั่วไป", {
      size: "xxs",
      color: LINE_THEME_.LIGHT_MUTED,
      wrap: true,
    }),
  ];

  const footer = lineCardFooter_([
    lineBtnUri_(
      "📱 เปิดแอปเบิก-คืน",
      appUrl,
      "primary",
      null,
      LINE_THEME_.BLUE_BTN,
    ),
  ]);

  return {
    text: textLines.join("\n"),
    flex: lineWrapFlex_(
      isWelcome ? "ยินดีต้อนรับสู่ผู้ช่วย BTT-Tools" : "เมนูผู้ช่วย BTT-Tools",
      header,
      body,
      footer,
    ),
  };
}

function lineBuildAppLinkMessage_() {
  const appUrl = lineAppUrl_();
  if (!appUrl) {
    return { text: "ยังไม่ได้ตั้งค่า APP_URL ในระบบครับ", flex: null };
  }
  const header = lineCardHeader_(
    LINE_THEME_.BLUE,
    "📱 BTT Field Tool",
    "Web App",
    "ระบบเบิก-คืนอุปกรณ์หน้างาน",
  );
  const body = [
    lineTxt_(
      "กดปุ่มด้านล่างเพื่อเปิดเว็บแอปสำหรับสแกน QR เบิก-คืน และเช็กสต็อกแบบเรียลไทม์",
      { size: "sm", color: "#334155", wrap: true },
    ),
  ];
  const footer = lineCardFooter_([
    lineBtnUri_(
      "เปิดแอปเบิก-คืน",
      appUrl,
      "primary",
      null,
      LINE_THEME_.BLUE_BTN,
    ),
    lineBtnMsg_("เมนูคำสั่ง", "!ช่วย", "secondary"),
  ]);
  return {
    text: "เปิด BTT Field Tool:\n" + appUrl,
    flex: lineWrapFlex_("ลิงก์เปิดแอป BTT Field Tool", header, body, footer),
  };
}

function lineBuildBorrowItemCard_(b) {
  const titleStr = (b.name ? b.name : b.code) + (b.qty > 1 ? " ×" + b.qty : "");
  let pill = linePill_(b.code, "#E2E8F0", "#334155");
  let border = LINE_THEME_.BORDER;
  let bg = LINE_THEME_.CARD_BG;

  if (b.isLost) {
    pill = linePill_("🚨 สูญหาย", "#FEE2E2", "#991B1B");
    border = "#FECACA";
    bg = "#FEF2F2";
  } else if (b.isLegacyMissing) {
    pill = linePill_("⚠️ ค้างกล่อง", "#FEE2E2", "#991B1B");
    border = "#FECACA";
    bg = "#FEF2F2";
  } else if (b.isLeft) {
    pill = linePill_("📍 ลืมหน้างาน", "#FEF3C7", "#92400E");
    border = "#FDE68A";
    bg = "#FFFBEB";
  } else if (b.isOverdue) {
    pill = linePill_("⏰ " + lineDaysLabel_(b.days), "#FFEDD5", "#9A3412");
    border = "#FED7AA";
  }

  const contents = [
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      alignItems: "flex-start",
      contents: [
        lineTxt_(titleStr, {
          size: "sm",
          weight: "bold",
          color: LINE_THEME_.DARK,
          wrap: true,
          flex: 1,
        }),
        pill,
      ],
    },
  ];

  const metaLine =
    (b.name && b.code !== "-" ? "[" + b.code + "] " : "") +
    "👤 " +
    b.borrower +
    " · " +
    b.shortDate;
  const daysTxt = lineDaysLabel_(b.days);
  contents.push({
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      lineTxt_(metaLine, { size: "xs", color: "#475569", wrap: true, flex: 1 }),
      lineTxt_(daysTxt || "-", {
        size: "xs",
        weight: b.isOverdue ? "bold" : "regular",
        color: b.isOverdue ? LINE_THEME_.ORANGE : LINE_THEME_.MUTED,
        align: "end",
        flex: 0,
      }),
    ],
  });

  if (b.site) {
    contents.push(
      lineTxt_("📍 " + b.site, { size: "xs", color: "#475569", wrap: true }),
    );
  }
  if (b.box) {
    const modeColor =
      b.isLost || b.isLegacyMissing
        ? LINE_THEME_.RED
        : b.isLeft
          ? LINE_THEME_.AMBER
          : "#475569";
    contents.push(
      lineTxt_("📦 " + b.box + " · " + b.mode, {
        size: "xs",
        weight: b.isFlagged ? "bold" : "regular",
        color: modeColor,
        wrap: true,
      }),
    );
  }
  return lineItemCard_(contents, bg, border);
}

// คงชื่อเดิมไว้เผื่อโค้ดอื่นเรียกใช้
function lineBuildBorrowItemBox_(b) {
  return lineBuildBorrowItemCard_(b);
}

function lineBuildActiveBorrowsReport_(limit, onlyFlagged, onlyOverdue) {
  const maxShow = limit || 20;
  const maxFlexShow = 8;
  const data = lineBuildActiveBorrowsData_(onlyFlagged, onlyOverdue);
  const appUrl = lineAppUrl_();

  const titleLabel = onlyFlagged
    ? "🚨 ของหาย / ลืมหน้างาน"
    : onlyOverdue
      ? "⏰ ยืมค้าง " + LINE_CFG_.OVERDUE_DAYS + "+ วัน"
      : "📋 กำลังยืมอยู่";

  if (!data.count) {
    const emptyText = onlyFlagged
      ? "🟢 ไม่มีรายการสงสัยสูญหาย ลืมไว้หน้างาน หรือค้างคืนจากกล่อง"
      : onlyOverdue
        ? "🟢 ไม่มีรายการยืมค้างนานเกิน " + LINE_CFG_.OVERDUE_DAYS + " วัน"
        : "✅ ขณะนี้ไม่มีรายการอุปกรณ์ที่กำลังถูกยืม";
    const header = lineCardHeader_(LINE_THEME_.GREEN, titleLabel, "0 รายการ");
    const body = [
      lineTxt_(emptyText, { size: "sm", color: "#334155", wrap: true }),
    ];
    const footBtns = [];
    if (onlyFlagged || onlyOverdue)
      footBtns.push(lineBtnMsg_("ดูของที่ยืมอยู่", "!ยืม", "secondary", 1));
    const appBtn = lineBtnUri_(
      "เปิดแอปเบิก-คืน",
      appUrl,
      "primary",
      footBtns.length ? 1 : null,
      LINE_THEME_.BLUE_BTN,
    );
    if (appBtn) footBtns.push(appBtn);
    return {
      count: 0,
      text: emptyText,
      flex: lineWrapFlex_(
        emptyText,
        header,
        body,
        lineCardFooter_([
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: footBtns,
          },
        ]),
      ),
    };
  }

  const flagParts = [];
  if (data.lostCnt) flagParts.push("สูญหาย " + data.lostCnt);
  if (data.leftCnt) flagParts.push("ลืมหน้างาน " + data.leftCnt);
  if (data.legacyMissCnt) flagParts.push("ค้างกล่อง " + data.legacyMissCnt);
  if (!onlyOverdue && data.overdueCnt)
    flagParts.push(
      "นาน " + LINE_CFG_.OVERDUE_DAYS + "+ วัน " + data.overdueCnt,
    );

  const lines = [titleLabel + " (" + data.count + " รายการ)"];
  if (flagParts.length) lines.push(flagParts.join(" · "));
  lines.push("──────────");

  data.items.slice(0, maxShow).forEach(function (b, idx) {
    const qtyStr = b.qty > 1 ? " ×" + b.qty : "";
    const daysStr = b.days !== null ? " (" + lineDaysLabel_(b.days) + ")" : "";
    const icon =
      b.isLost || b.isLegacyMissing
        ? "🚨 "
        : b.isLeft
          ? "📍 "
          : b.isOverdue
            ? "⏰ "
            : "";
    lines.push(
      idx + 1 + ". " + icon + (b.name || b.code) + qtyStr + " [" + b.code + "]",
    );
    lines.push("   👤 " + b.borrower + " · " + b.shortDate + daysStr);
    if (b.site) lines.push("   📍 " + b.site);
    if (b.box) lines.push("   📦 " + b.box + " (" + b.mode + ")");
  });
  if (data.count > maxShow)
    lines.push("...และอีก " + (data.count - maxShow) + " รายการ");

  const headColor =
    onlyFlagged || data.lostCnt || data.legacyMissCnt
      ? LINE_THEME_.RED
      : onlyOverdue
        ? LINE_THEME_.ORANGE
        : data.leftCnt
          ? LINE_THEME_.AMBER
          : LINE_THEME_.NAVY;
  const header = lineCardHeader_(
    headColor,
    titleLabel,
    data.count + " รายการ",
    flagParts.join(" · "),
  );

  const body = [];
  const shownFlex = data.items.slice(0, maxFlexShow);
  shownFlex.forEach(function (b) {
    body.push(lineBuildBorrowItemCard_(b));
  });
  if (data.count > shownFlex.length) {
    body.push(
      lineTxt_(
        "และอีก " +
          (data.count - shownFlex.length) +
          " รายการ (เปิดแอปเพื่อดูทั้งหมด)",
        {
          size: "xs",
          color: LINE_THEME_.MUTED,
          align: "center",
          wrap: true,
          margin: "xs",
        },
      ),
    );
  }

  const rowBtns = [];
  if (onlyFlagged || onlyOverdue) {
    rowBtns.push(lineBtnMsg_("ยืมทั้งหมด", "!ยืม", "secondary", 1));
  } else if (data.lostCnt + data.leftCnt + data.legacyMissCnt > 0) {
    rowBtns.push(lineBtnMsg_("หาย / ลืม", "!หาย", "secondary", 1));
  } else if (data.overdueCnt > 0) {
    rowBtns.push(lineBtnMsg_("เกิน 7 วัน", "!ค้าง", "secondary", 1));
  } else {
    rowBtns.push(lineBtnMsg_("สรุปวันนี้", "!สรุป", "secondary", 1));
  }
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    1,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) rowBtns.push(appBtn);

  const footer = lineCardFooter_([
    { type: "box", layout: "horizontal", spacing: "sm", contents: rowBtns },
  ]);
  const alt =
    titleLabel +
    " " +
    data.count +
    " รายการ" +
    (flagParts.length ? " · " + flagParts.join(" ") : "");

  return {
    count: data.count,
    text: lineTruncate_(lines.join("\n")),
    flex: lineWrapFlex_(alt, header, body, footer),
  };
}

function lineBuildMissingReport_(limit) {
  return lineBuildActiveBorrowsReport_(limit || 20, true, false);
}

function lineBuildOverdueReport_(limit) {
  return lineBuildActiveBorrowsReport_(limit || 20, false, true);
}

function lineBuildLowStockReport_(limit) {
  const maxShow = limit || 20;
  const maxFlexShow = 8;
  const data = lineBuildLowStockData_();
  const appUrl = lineAppUrl_();

  if (data.emptySheet) {
    return {
      count: 0,
      text: "✅ ยังไม่มีข้อมูลอุปกรณ์ในชีต " + CONFIG.SHEETS.ASSETS,
      flex: null,
    };
  }
  if (!data.count) {
    const emptyText = "✅ อุปกรณ์ทั้งหมดมีสต็อกสูงกว่าเกณฑ์ Stock Min แล้ว";
    const header = lineCardHeader_(
      LINE_THEME_.GREEN,
      "✅ สต็อกปกติทุกรายการ",
      "0 รายการ",
    );
    const body = [
      lineTxt_("ไม่มีอุปกรณ์ที่ต่ำกว่าเกณฑ์ขั้นต่ำในขณะนี้", {
        size: "sm",
        color: "#334155",
        wrap: true,
      }),
    ];
    const footBtns = [lineBtnMsg_("ดูของที่ยืมอยู่", "!ยืม", "secondary", 1)];
    const appBtn = lineBtnUri_(
      "เปิดแอปเบิก-คืน",
      appUrl,
      "primary",
      1,
      LINE_THEME_.BLUE_BTN,
    );
    if (appBtn) footBtns.push(appBtn);
    return {
      count: 0,
      text: emptyText,
      flex: lineWrapFlex_(
        emptyText,
        header,
        body,
        lineCardFooter_([
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: footBtns,
          },
        ]),
      ),
    };
  }

  const lines = [
    "⚠️ ของใกล้หมด / ต้องซื้อเพิ่ม (" + data.count + " รายการ)",
    "──────────",
  ];
  data.items.slice(0, maxShow).forEach(function (it, idx) {
    let s =
      idx +
      1 +
      ". " +
      it.name +
      " [" +
      it.id +
      "] — เหลือ " +
      it.total +
      "/" +
      it.min;
    if (it.loc) s += " (" + it.loc + ")";
    lines.push(s);
  });
  if (data.count > maxShow)
    lines.push("...และอีก " + (data.count - maxShow) + " รายการ");

  const outOfStockCnt = data.items.filter(function (it) {
    return it.total <= 0;
  }).length;
  const header = lineCardHeader_(
    outOfStockCnt > 0 ? LINE_THEME_.RED : LINE_THEME_.AMBER,
    "⚠️ ของใกล้หมด / ต้องซื้อ",
    data.count + " รายการ",
    outOfStockCnt > 0
      ? "หมดสต็อกแล้ว " + outOfStockCnt + " รายการ · เรียงจากขาดมากสุด"
      : "เรียงจากรายการที่ขาดมากที่สุดก่อน",
  );

  const body = [];
  const shown = data.items.slice(0, maxFlexShow);
  shown.forEach(function (it) {
    const zero = it.total <= 0;
    const subParts = [it.id];
    if (it.loc) subParts.push("📍 " + it.loc);
    const barColor = zero ? LINE_THEME_.RED : "#D97706";
    const ratio = it.min > 0 ? it.total / it.min : 0;

    body.push(
      lineItemCard_(
        [
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            alignItems: "flex-start",
            contents: [
              lineTxt_(it.name, {
                size: "sm",
                weight: "bold",
                color: LINE_THEME_.DARK,
                wrap: true,
                flex: 1,
              }),
              linePill_(
                zero ? "หมด 0/" + it.min : "เหลือ " + it.total + "/" + it.min,
                zero ? "#FEE2E2" : "#FEF3C7",
                zero ? "#991B1B" : "#92400E",
              ),
            ],
          },
          lineProgressBar_(ratio, barColor, "#FEE2E2"),
          lineTxt_(subParts.join(" · "), {
            size: "xxs",
            color: LINE_THEME_.MUTED,
            wrap: true,
          }),
        ],
        zero ? "#FEF2F2" : LINE_THEME_.CARD_BG,
        zero ? "#FECACA" : LINE_THEME_.BORDER,
      ),
    );
  });
  if (data.count > shown.length) {
    body.push(
      lineTxt_(
        "และอีก " +
          (data.count - shown.length) +
          " รายการ (เปิดแอปเพื่อดูทั้งหมด)",
        { size: "xs", color: LINE_THEME_.MUTED, align: "center", wrap: true },
      ),
    );
  }

  const footBtns = [lineBtnMsg_("สรุปวันนี้", "!สรุป", "secondary", 1)];
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    1,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) footBtns.push(appBtn);

  return {
    count: data.count,
    text: lineTruncate_(lines.join("\n")),
    flex: lineWrapFlex_(
      "ของใกล้หมด " + data.count + " รายการ",
      header,
      body,
      lineCardFooter_([
        {
          type: "box",
          layout: "horizontal",
          spacing: "sm",
          contents: footBtns,
        },
      ]),
    ),
  };
}

function lineBuildBoxReport_(boxInput) {
  const data = lineBuildBoxData_(boxInput);
  const appUrl = lineAppUrl_();

  if (!data.ok) {
    const icon = data.notFound ? "❌ " : "⚠️ ";
    const header = lineCardHeader_(
      LINE_THEME_.SLATE,
      icon +
        (data.notFound ? "ไม่พบกล่อง " + data.want : "รหัสกล่องไม่ถูกต้อง"),
    );
    const body = [
      lineTxt_(data.error, { size: "sm", color: "#334155", wrap: true }),
    ];
    return {
      count: 0,
      text: icon + data.error,
      flex: lineWrapFlex_(
        data.error,
        header,
        body,
        lineCardFooter_([lineBtnMsg_("เมนูคำสั่ง", "!ช่วย", "secondary")]),
      ),
    };
  }

  const hasUrgent = data.lostCnt + data.legacyMissCnt > 0;
  let headColor = LINE_THEME_.GREEN;
  let statusSub = "🟢 ครบชุด พร้อมใช้งาน (" + data.items.length + " ชิ้น)";
  if (data.outs.length > 0) {
    headColor = hasUrgent ? LINE_THEME_.RED : LINE_THEME_.AMBER;
    statusSub =
      (hasUrgent ? "🚨 ไม่ครบชุด · " : "🟡 กำลังถูกยืม · ") +
      "ค้างออก " +
      data.outs.length +
      " รายการ";
    if (data.notReadyCnt > 0) statusSub += " · ไม่พร้อมใช้ " + data.notReadyCnt;
  } else if (data.notReadyCnt > 0) {
    headColor = LINE_THEME_.ORANGE;
    statusSub =
      "🟠 มีของไม่พร้อมใช้งาน " +
      data.notReadyCnt +
      "/" +
      data.items.length +
      " ชิ้น";
  }

  const flagParts = [];
  if (data.lostCnt) flagParts.push("สูญหาย " + data.lostCnt);
  if (data.leftCnt) flagParts.push("ลืมหน้างาน " + data.leftCnt);
  if (data.legacyMissCnt) flagParts.push("ค้างกล่อง " + data.legacyMissCnt);
  if (flagParts.length) statusSub += "\n" + flagParts.join(" · ");

  const lines = ["📦 กล่อง " + data.want, "──────────", statusSub];
  data.items.slice(0, 25).forEach(function (it, idx) {
    const bList = data.outByCode[it.id.toUpperCase()] || [];
    const hasLost = bList.some(function (x) {
      return x.mode === "สงสัยสูญหาย" || x.mode === "ค้างคืนจากกล่อง";
    });
    const hasLeft = bList.some(function (x) {
      return x.mode === "ลืมไว้หน้างาน";
    });
    const icon = bList.length
      ? hasLost
        ? "🚨"
        : hasLeft
          ? "📍"
          : "🟡"
      : it.status === "พร้อมใช้งาน"
        ? "🟢"
        : "🔴";
    lines.push(idx + 1 + ". " + icon + " " + it.name + " [" + it.id + "]");
    if (bList.length) {
      bList.forEach(function (b) {
        lines.push(
          "   ↳ [" +
            b.mode +
            "] " +
            b.borrower +
            " · " +
            b.site +
            " (" +
            b.shortDate +
            ")",
        );
      });
    } else if (it.status !== "พร้อมใช้งาน") {
      lines.push("   ↳ " + it.status + " · " + it.loc);
    } else {
      lines.push("   ↳ " + it.loc);
    }
  });
  if (data.orphanOuts.length) {
    lines.push("", "⚠️ รายการค้างเดิมที่เคยผูกกล่องนี้:");
    data.orphanOuts.slice(0, 10).forEach(function (b) {
      lines.push(
        "• [" +
          b.code +
          "] " +
          b.mode +
          " · " +
          b.borrower +
          " (" +
          b.shortDate +
          ")",
      );
    });
  }

  const header = lineCardHeader_(
    headColor,
    "📦 กล่อง " + data.want,
    data.items.length + " ชิ้น",
    statusSub,
  );
  const body = [];
  const shown = data.items.slice(0, 10);
  shown.forEach(function (it) {
    const bList = data.outByCode[it.id.toUpperCase()] || [];
    const hasLost = bList.some(function (x) {
      return x.mode === "สงสัยสูญหาย" || x.mode === "ค้างคืนจากกล่อง";
    });
    const hasLeft = bList.some(function (x) {
      return x.mode === "ลืมไว้หน้างาน";
    });

    let pill = linePill_(it.id, "#DCFCE7", "#166534");
    let bg = LINE_THEME_.CARD_BG;
    let border = LINE_THEME_.BORDER;
    if (bList.length) {
      if (hasLost) {
        pill = linePill_("🚨 สูญหาย", "#FEE2E2", "#991B1B");
        bg = "#FEF2F2";
        border = "#FECACA";
      } else if (hasLeft) {
        pill = linePill_("📍 ลืมหน้างาน", "#FEF3C7", "#92400E");
        bg = "#FFFBEB";
        border = "#FDE68A";
      } else {
        pill = linePill_("กำลังยืม", "#DBEAFE", "#1E40AF");
      }
    } else if (it.status !== "พร้อมใช้งาน") {
      pill = linePill_(it.status.slice(0, 12), "#FEE2E2", "#991B1B");
      bg = "#FEF2F2";
      border = "#FECACA";
    }

    const rowContents = [
      {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        alignItems: "flex-start",
        contents: [
          lineTxt_(it.name, {
            size: "sm",
            weight: "bold",
            color: LINE_THEME_.DARK,
            wrap: true,
            flex: 1,
          }),
          pill,
        ],
      },
    ];
    if (bList.length) {
      bList.forEach(function (b) {
        const dStr = b.days !== null ? " (" + lineDaysLabel_(b.days) + ")" : "";
        const modeCol =
          b.mode === "สงสัยสูญหาย" || b.mode === "ค้างคืนจากกล่อง"
            ? LINE_THEME_.RED
            : b.mode === "ลืมไว้หน้างาน"
              ? LINE_THEME_.AMBER
              : "#475569";
        rowContents.push(
          lineTxt_(
            "[" + it.id + "] " + b.borrower + " · " + b.shortDate + dStr,
            { size: "xs", weight: "bold", color: modeCol, wrap: true },
          ),
        );
        if (b.site && b.site !== "-") {
          rowContents.push(
            lineTxt_("📍 " + b.site, {
              size: "xxs",
              color: LINE_THEME_.MUTED,
              wrap: true,
            }),
          );
        }
      });
    } else if (it.status !== "พร้อมใช้งาน") {
      rowContents.push(
        lineTxt_("[" + it.id + "] ⚠️ " + it.status + " · " + it.loc, {
          size: "xs",
          color: LINE_THEME_.RED,
          wrap: true,
        }),
      );
    } else {
      rowContents.push(
        lineTxt_("[" + it.id + "] 📍 " + it.loc, {
          size: "xxs",
          color: LINE_THEME_.MUTED,
          wrap: true,
        }),
      );
    }

    body.push(lineItemCard_(rowContents, bg, border));
  });

  if (data.items.length > shown.length) {
    body.push(
      lineTxt_(
        "และอีก " +
          (data.items.length - shown.length) +
          " ชิ้น (เปิดแอปเพื่อดูทั้งหมด)",
        { size: "xs", color: LINE_THEME_.MUTED, align: "center", wrap: true },
      ),
    );
  }

  if (data.orphanOuts.length) {
    body.push(lineSep_("sm"));
    body.push(
      lineTxt_(
        "⚠️ ค้างเดิมที่เคยผูกกล่องนี้ (" + data.orphanOuts.length + ")",
        { size: "xs", weight: "bold", color: LINE_THEME_.AMBER },
      ),
    );
    data.orphanOuts.slice(0, 5).forEach(function (b) {
      body.push(
        lineTxt_(
          "• [" +
            b.code +
            "] " +
            b.mode +
            " · " +
            b.borrower +
            " (" +
            b.shortDate +
            ")",
          { size: "xs", color: "#475569", wrap: true },
        ),
      );
    });
  }

  const footBtns = [];
  if (data.outs.length > 0)
    footBtns.push(lineBtnMsg_("ยืมทั้งหมด", "!ยืม", "secondary", 1));
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    data.outs.length > 0 ? 1 : null,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) footBtns.push(appBtn);

  const footer = lineCardFooter_(
    footBtns.length
      ? [
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: footBtns,
          },
        ]
      : [],
  );
  const alt =
    "กล่อง " +
    data.want +
    ": " +
    (data.outs.length
      ? "ค้างออก " + data.outs.length + " รายการ"
      : "ครบชุด พร้อมใช้ (" + data.items.length + " ชิ้น)");

  return {
    count: data.outs.length,
    text: lineTruncate_(lines.join("\n")),
    flex: lineWrapFlex_(alt, header, body, footer),
  };
}

/** การ์ดค้นหาอุปกรณ์ทันทีจากชีต (0 โควตา AI) — เช่น "ประแจมีไหม", "TO-104", "!หา สว่าน" */
function lineBuildAssetLookupReport_(rawQuery) {
  const data = lineSearchAssetsData_(rawQuery);
  if (!data.totalMatched) return null;

  const appUrl = lineAppUrl_();
  const isSingle = data.totalMatched === 1;
  const first = data.items[0];
  const anyUrgent = data.items.some(function (it) {
    return it.hasFlagged;
  });

  let headColor = LINE_THEME_.GREEN;
  if (anyUrgent) headColor = LINE_THEME_.RED;
  else if (data.readyCnt === 0 && data.borrowedCnt > 0)
    headColor = LINE_THEME_.AMBER;
  else if (data.readyCnt === 0) headColor = LINE_THEME_.SLATE;

  const title = isSingle ? first.name : '🔍 ผลค้นหา: "' + data.query + '"';
  const subtitle = isSingle
    ? first.cat
      ? first.id + " · " + first.cat
      : first.id
    : "พร้อมใช้ " +
      data.readyCnt +
      " · กำลังยืม " +
      data.borrowedCnt +
      (data.lowCnt ? " · ใกล้หมด " + data.lowCnt : "");

  // Fallback Text
  const lines = [
    title + (isSingle ? "" : " (" + data.totalMatched + " รายการ)"),
    "──────────",
  ];
  data.items.slice(0, 12).forEach(function (it, idx) {
    lines.push((isSingle ? "" : idx + 1 + ". ") + it.name + " [" + it.id + "]");
    lines.push(
      "   📦 สต็อกรวม " +
        it.total +
        " (BTT " +
        it.btt +
        " / TKE " +
        it.tke +
        (it.min > 0 ? " · Min " + it.min : "") +
        ")",
    );
    lines.push(
      "   📍 เก็บที่: " + it.loc + (it.box ? " · กล่อง " + it.box : ""),
    );
    if (it.holds.length) {
      it.holds.forEach(function (h) {
        lines.push(
          "   👤 [" +
            h.mode +
            "] " +
            h.borrower +
            (h.site ? " · " + h.site : "") +
            " (" +
            h.shortDate +
            ")",
        );
      });
    } else {
      lines.push("   สถานะ: " + it.status);
    }
    if (it.remark) lines.push("   📝 " + it.remark);
  });
  if (data.totalMatched > 12)
    lines.push("...และอีก " + (data.totalMatched - 12) + " รายการ");

  // Flex Body
  const body = [];
  let heroUrl = "";
  let singleBoxBtn = null;

  if (isSingle) {
    if (first.imgUrl) heroUrl = first.imgUrl;
    if (first.box)
      singleBoxBtn = lineBtnMsg_(
        "เช็ก " + first.box,
        "!กล่อง " + first.box,
        "secondary",
        1,
      );

    const kpiRow = {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: [
        lineKpiCell_("#EFF6FF", "#1D4ED8", first.btt, "BTT"),
        lineKpiCell_("#F0FDFA", "#0F766E", first.tke, "TKE"),
        lineKpiCell_(
          first.total <= 0
            ? "#FEF2F2"
            : first.min > 0 && first.total <= first.min
              ? "#FFFBEB"
              : "#F0FDF4",
          first.total <= 0
            ? "#B91C1C"
            : first.min > 0 && first.total <= first.min
              ? "#B45309"
              : "#15803D",
          first.total,
          "รวม",
        ),
        lineKpiCell_(
          "#F1F5F9",
          "#475569",
          first.min > 0 ? first.min : "-",
          "Min",
        ),
      ],
    };
    body.push(kpiRow);
    body.push(
      lineKvRow_(
        "สถานะ",
        first.status,
        first.status === "พร้อมใช้งาน" ? LINE_THEME_.GREEN : LINE_THEME_.RED,
      ),
    );
    body.push(lineKvRow_("ที่จัดเก็บ", first.loc));
    if (first.box)
      body.push(lineKvRow_("อยู่กล่อง", first.box, LINE_THEME_.BLUE));
    if (first.remark)
      body.push(lineKvRow_("หมายเหตุ", first.remark, LINE_THEME_.SLATE));

    if (first.holds.length) {
      body.push(lineSep_("sm"));
      body.push(
        lineTxt_("👤 ผู้ที่กำลังยืม (" + first.holds.length + ")", {
          size: "xs",
          weight: "bold",
          color: LINE_THEME_.DARK,
        }),
      );
      first.holds.slice(0, 5).forEach(function (h) {
        body.push(lineBuildBorrowItemCard_(h));
      });
    } else {
      body.push(
        lineItemCard_(
          [
            lineTxt_(
              first.status === "พร้อมใช้งาน" && first.total > 0
                ? "🟢 ไม่มีคนยืมค้าง — พร้อมเบิกใช้งานทันที"
                : "ℹ️ ไม่มีรายการยืมค้างในระบบ",
              {
                size: "xs",
                weight: "bold",
                color:
                  first.status === "พร้อมใช้งาน" && first.total > 0
                    ? LINE_THEME_.GREEN
                    : LINE_THEME_.SLATE,
                wrap: true,
              },
            ),
          ],
          first.status === "พร้อมใช้งาน" && first.total > 0
            ? "#F0FDF4"
            : LINE_THEME_.SOFT_BG,
          first.status === "พร้อมใช้งาน" && first.total > 0
            ? "#BBF7D0"
            : LINE_THEME_.BORDER,
        ),
      );
    }
  } else {
    const shown = data.items.slice(0, 7);
    shown.forEach(function (it) {
      let pill = linePill_("มี " + it.total + " ชิ้น", "#DCFCE7", "#166534");
      let bg = LINE_THEME_.CARD_BG;
      let border = LINE_THEME_.BORDER;
      if (it.hasFlagged) {
        pill = linePill_("🚨 สูญหาย/ลืม", "#FEE2E2", "#991B1B");
        bg = "#FEF2F2";
        border = "#FECACA";
      } else if (it.total <= 0) {
        pill = linePill_("หมด 0", "#FEE2E2", "#991B1B");
        bg = "#FEF2F2";
        border = "#FECACA";
      } else if (it.status !== "พร้อมใช้งาน") {
        pill = linePill_(it.status.slice(0, 12), "#FEF3C7", "#92400E");
      } else if (it.holds.length > 0 && it.total <= it.holds.length) {
        pill = linePill_("ถูกยืมอยู่", "#DBEAFE", "#1E40AF");
      }

      const row = [
        {
          type: "box",
          layout: "horizontal",
          spacing: "sm",
          alignItems: "flex-start",
          contents: [
            lineTxt_(it.name, {
              size: "sm",
              weight: "bold",
              color: LINE_THEME_.DARK,
              wrap: true,
              flex: 1,
            }),
            pill,
          ],
        },
        lineTxt_(
          "[" +
            it.id +
            "] BTT " +
            it.btt +
            " · TKE " +
            it.tke +
            " · 📍 " +
            it.loc +
            (it.box ? " · " + it.box : ""),
          {
            size: "xxs",
            color: LINE_THEME_.MUTED,
            wrap: true,
          },
        ),
      ];
      if (it.holds.length) {
        const h0 = it.holds[0];
        const more =
          it.holds.length > 1 ? " (+" + (it.holds.length - 1) + ")" : "";
        row.push(
          lineTxt_(
            "👤 " +
              h0.borrower +
              (h0.site ? " · " + h0.site : "") +
              " (" +
              h0.mode +
              ")" +
              more,
            {
              size: "xxs",
              weight: "bold",
              color:
                h0.isLost || h0.isLegacyMissing
                  ? LINE_THEME_.RED
                  : h0.isLeft
                    ? LINE_THEME_.AMBER
                    : "#1E40AF",
              wrap: true,
            },
          ),
        );
      }
      body.push(lineItemCard_(row, bg, border));
    });
    if (data.totalMatched > shown.length) {
      body.push(
        lineTxt_(
          "และอีก " +
            (data.totalMatched - shown.length) +
            " รายการ (พิมพ์ชื่อให้แคบลงหรือเปิดแอป)",
          {
            size: "xs",
            color: LINE_THEME_.MUTED,
            align: "center",
            wrap: true,
          },
        ),
      );
    }
    // ถ้าทุกชิ้นที่เจออยู่กล่องเดียวกัน แสดงปุ่มเช็กกล่อง
    const boxes = {};
    data.items.slice(0, 7).forEach(function (it) {
      if (it.box) boxes[it.box] = true;
    });
    const boxKeys = Object.keys(boxes);
    if (boxKeys.length === 1) {
      singleBoxBtn = lineBtnMsg_(
        "เช็ก " + boxKeys[0],
        "!กล่อง " + boxKeys[0],
        "secondary",
        1,
      );
    }
  }

  const header = lineCardHeader_(
    headColor,
    title,
    isSingle ? first.id : data.totalMatched + " รายการ",
    subtitle,
  );

  const footBtns = [];
  if (singleBoxBtn) footBtns.push(singleBoxBtn);
  else if (data.borrowedCnt > 0)
    footBtns.push(lineBtnMsg_("ยืมทั้งหมด", "!ยืม", "secondary", 1));
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    footBtns.length ? 1 : null,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) footBtns.push(appBtn);

  const alt = isSingle
    ? first.name +
      " [" +
      first.id +
      "] เหลือ " +
      first.total +
      " · " +
      first.loc
    : 'ค้นหา "' +
      data.query +
      '" พบ ' +
      data.totalMatched +
      " รายการ (พร้อมใช้ " +
      data.readyCnt +
      ")";

  return {
    count: data.totalMatched,
    text: lineTruncate_(lines.join("\n")),
    flex: lineWrapFlex_(
      alt,
      header,
      body,
      lineCardFooter_(
        footBtns.length
          ? [
              {
                type: "box",
                layout: "horizontal",
                spacing: "sm",
                contents: footBtns,
              },
            ]
          : [],
      ),
      heroUrl,
    ),
  };
}

/** การ์ดสรุปของที่ผู้เบิกรายคนกำลังถืออยู่ (0 โควตา AI) */
function lineBuildBorrowerReport_(targetName) {
  const data = lineBuildBorrowerData_(targetName);
  const appUrl = lineAppUrl_();
  const flagged = data.lostCnt + data.leftCnt + data.legacyMissCnt;

  if (!data.count) {
    const emptyText =
      "🟢 " + data.displayName + " ไม่มีรายการอุปกรณ์ที่กำลังยืมค้างในขณะนี้";
    const header = lineCardHeader_(
      LINE_THEME_.GREEN,
      "👤 " + data.displayName,
      "0 ชิ้น",
      "ไม่มีของค้างยืม",
    );
    const body = [
      lineTxt_("คืนครบหมดแล้ว หรือยังไม่มีการเบิกในขณะนี้", {
        size: "sm",
        color: "#334155",
        wrap: true,
      }),
    ];
    return {
      count: 0,
      text: emptyText,
      flex: lineWrapFlex_(
        emptyText,
        header,
        body,
        lineCardFooter_([lineBtnMsg_("ดูยืมทั้งหมด", "!ยืม", "secondary")]),
      ),
    };
  }

  const lines = [
    "👤 รายการที่ " +
      data.displayName +
      " กำลังถือ (" +
      data.count +
      " รายการ)",
    "──────────",
  ];
  data.items.slice(0, 15).forEach(function (b, idx) {
    const dStr = b.days !== null ? " (" + lineDaysLabel_(b.days) + ")" : "";
    lines.push(
      idx + 1 + ". " + (b.name || b.code) + " [" + b.code + "]" + dStr,
    );
    if (b.site) lines.push("   📍 " + b.site);
    if (b.box) lines.push("   📦 " + b.box + " (" + b.mode + ")");
  });

  const headColor =
    data.lostCnt + data.legacyMissCnt > 0
      ? LINE_THEME_.RED
      : data.leftCnt > 0
        ? LINE_THEME_.AMBER
        : data.overdueCnt > 0
          ? LINE_THEME_.ORANGE
          : LINE_THEME_.NAVY;
  const subParts = [];
  if (flagged) subParts.push("หาย/ลืม " + flagged);
  if (data.overdueCnt)
    subParts.push("เกิน " + LINE_CFG_.OVERDUE_DAYS + " วัน " + data.overdueCnt);
  const header = lineCardHeader_(
    headColor,
    "👤 " + data.displayName,
    data.count + " รายการ",
    subParts.join(" · ") || "รายการกำลังยืม",
  );

  const body = [];
  data.items.slice(0, 8).forEach(function (b) {
    body.push(lineBuildBorrowItemCard_(b));
  });
  if (data.count > 8) {
    body.push(
      lineTxt_(
        "และอีก " + (data.count - 8) + " รายการ (เปิดแอปเพื่อดูทั้งหมด)",
        { size: "xs", color: LINE_THEME_.MUTED, align: "center", wrap: true },
      ),
    );
  }

  const footBtns = [lineBtnMsg_("ยืมทั้งหมด", "!ยืม", "secondary", 1)];
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    1,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) footBtns.push(appBtn);

  return {
    count: data.count,
    text: lineTruncate_(lines.join("\n")),
    flex: lineWrapFlex_(
      data.displayName + " กำลังถือ " + data.count + " รายการ",
      header,
      body,
      lineCardFooter_([
        {
          type: "box",
          layout: "horizontal",
          spacing: "sm",
          contents: footBtns,
        },
      ]),
    ),
  };
}

/** ครอบคำตอบจาก AI (LineAI.gs) ให้อยู่ใน Flex Card สวยงาม */
function lineBuildAiReplyFlex_(question, answerText) {
  const cleanAns = String(answerText || "").trim();
  const appUrl = lineAppUrl_();
  const qShort = String(question || "")
    .trim()
    .slice(0, 60);

  const header = lineCardHeader_(
    LINE_THEME_.INDIGO,
    "🤖 ผู้ช่วย AI · BTT-Tools",
    "AI",
    qShort
      ? 'ถาม: "' +
          qShort +
          (String(question || "").trim().length > 60 ? "..." : "") +
          '"'
      : "",
  );

  // แบ่งย่อหน้าให้อ่านง่ายและกันข้อความยาวเกิน bubble
  const capped =
    cleanAns.length > 1800
      ? cleanAns.slice(0, 1780) + "\n...(ตัดข้อความที่ยาว)"
      : cleanAns;
  const paragraphs = capped.split(/\n{2,}/).filter(function (p) {
    return p.trim() !== "";
  });
  const body = [];
  paragraphs.slice(0, 8).forEach(function (p) {
    body.push(lineTxt_(p.trim(), { size: "sm", color: "#1E293B", wrap: true }));
  });
  body.push(lineSep_("sm"));
  body.push(
    lineTxt_("อ้างอิงจากข้อมูลสดในชีต BTT-Tools", {
      size: "xxs",
      color: LINE_THEME_.LIGHT_MUTED,
      wrap: true,
    }),
  );

  const rowBtns = [lineBtnMsg_("สรุปวันนี้", "!สรุป", "secondary", 1)];
  const appBtn = lineBtnUri_(
    "เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    1,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) rowBtns.push(appBtn);

  return lineWrapFlex_(
    cleanAns,
    header,
    body,
    lineCardFooter_([
      { type: "box", layout: "horizontal", spacing: "sm", contents: rowBtns },
    ]),
  );
}

function lineBuildDailySummary_() {
  const borrowData = lineBuildActiveBorrowsData_(false, false);
  const lowData = lineBuildLowStockData_();
  const appUrl = lineAppUrl_();
  const flaggedCnt =
    borrowData.lostCnt + borrowData.leftCnt + borrowData.legacyMissCnt;
  const nowStr = lineNowText_();

  const textParts = [
    "📊 สรุป BTT-Tools (" + nowStr + ")",
    "กำลังยืม " +
      borrowData.count +
      " · เกิน " +
      LINE_CFG_.OVERDUE_DAYS +
      " วัน " +
      borrowData.overdueCnt +
      " · หาย/ลืม " +
      flaggedCnt +
      " · ใกล้หมด " +
      lowData.count,
  ];
  if (borrowData.count) {
    textParts.push("──────────", "📋 กำลังยืม (แสดงสูงสุด 8):");
    borrowData.items.slice(0, 8).forEach(function (b, i) {
      const d = b.days !== null ? " (" + lineDaysLabel_(b.days) + ")" : "";
      textParts.push(
        i +
          1 +
          ". " +
          (b.name || b.code) +
          " — " +
          b.borrower +
          d +
          (b.site ? " · " + b.site : ""),
      );
    });
  }
  if (lowData.count) {
    textParts.push("──────────", "⚠️ ใกล้หมด (แสดงสูงสุด 5):");
    lowData.items.slice(0, 5).forEach(function (it, i) {
      textParts.push(
        i + 1 + ". " + it.name + " เหลือ " + it.total + "/" + it.min,
      );
    });
  } else {
    textParts.push("──────────", "✅ สต็อกปกติทุกรายการ");
  }
  if (appUrl) textParts.push("", "เปิดแอป:\n" + appUrl);

  const header = lineCardHeader_(
    LINE_THEME_.DARK,
    "📊 แดชบอร์ด BTT-Tools",
    "สรุปสด",
    "อัปเดต " + nowStr,
  );
  const kpiRow = {
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      lineKpiCell_("#EFF6FF", "#1D4ED8", borrowData.count, "ยืมอยู่", "!ยืม"),
      lineKpiCell_(
        borrowData.overdueCnt > 0 ? "#FFF7ED" : "#F0FDF4",
        borrowData.overdueCnt > 0 ? "#C2410C" : "#15803D",
        borrowData.overdueCnt,
        "7+ วัน",
        "!ค้าง",
      ),
      lineKpiCell_(
        flaggedCnt > 0 ? "#FEF2F2" : "#F0FDF4",
        flaggedCnt > 0 ? "#B91C1C" : "#15803D",
        flaggedCnt,
        "หาย/ลืม",
        "!หาย",
      ),
      lineKpiCell_(
        lowData.count > 0 ? "#FFFBEB" : "#F0FDF4",
        lowData.count > 0 ? "#B45309" : "#15803D",
        lowData.count,
        "ใกล้หมด",
        "!หมด",
      ),
    ],
  };

  const body = [kpiRow];

  if (flaggedCnt > 0 || borrowData.overdueCnt > 0) {
    const alerts = [];
    if (borrowData.lostCnt) alerts.push("🚨 สูญหาย " + borrowData.lostCnt);
    if (borrowData.legacyMissCnt)
      alerts.push("⚠️ ค้างกล่อง " + borrowData.legacyMissCnt);
    if (borrowData.leftCnt) alerts.push("📍 ลืมหน้างาน " + borrowData.leftCnt);
    if (borrowData.overdueCnt)
      alerts.push(
        "⏰ เกิน " + LINE_CFG_.OVERDUE_DAYS + " วัน " + borrowData.overdueCnt,
      );
    body.push({
      type: "box",
      layout: "vertical",
      backgroundColor: flaggedCnt > 0 ? "#FEF2F2" : "#FFF7ED",
      borderColor: flaggedCnt > 0 ? "#FECACA" : "#FED7AA",
      borderWidth: "1px",
      cornerRadius: "8px",
      paddingAll: "8px",
      contents: [
        lineTxt_(alerts.join("  ·  "), {
          size: "xxs",
          weight: "bold",
          color: flaggedCnt > 0 ? "#991B1B" : "#9A3412",
          wrap: true,
          align: "center",
        }),
      ],
    });
  }

  body.push(lineSep_("sm"));

  if (!borrowData.count) {
    body.push(
      lineTxt_("✅ ขณะนี้ไม่มีอุปกรณ์ที่กำลังถูกยืม", {
        size: "xs",
        color: LINE_THEME_.GREEN,
        wrap: true,
      }),
    );
  } else {
    body.push(
      lineTxt_("📋 กำลังยืมล่าสุด/เร่งด่วน (" + borrowData.count + ")", {
        size: "xs",
        weight: "bold",
        color: LINE_THEME_.DARK,
      }),
    );
    borrowData.items.slice(0, 5).forEach(function (b) {
      const icon =
        b.isLost || b.isLegacyMissing
          ? "🚨 "
          : b.isLeft
            ? "📍 "
            : b.isOverdue
              ? "⏰ "
              : "• ";
      const dTxt = lineDaysLabel_(b.days);
      const meta = b.borrower + (b.site ? " · " + b.site : "");
      body.push(
        lineItemCard_(
          [
            {
              type: "box",
              layout: "horizontal",
              spacing: "sm",
              contents: [
                lineTxt_(
                  icon + (b.name || b.code) + (b.qty > 1 ? " ×" + b.qty : ""),
                  {
                    size: "xs",
                    weight: "bold",
                    color: "#1E293B",
                    wrap: true,
                    flex: 1,
                  },
                ),
                lineTxt_(dTxt || "-", {
                  size: "xs",
                  weight: b.isOverdue ? "bold" : "regular",
                  color: b.isOverdue ? LINE_THEME_.ORANGE : LINE_THEME_.MUTED,
                  align: "end",
                  flex: 0,
                }),
              ],
            },
            lineTxt_(meta, {
              size: "xxs",
              color: LINE_THEME_.MUTED,
              wrap: true,
            }),
          ],
          b.isLost || b.isLegacyMissing
            ? "#FEF2F2"
            : b.isLeft
              ? "#FFFBEB"
              : LINE_THEME_.CARD_BG,
          b.isLost || b.isLegacyMissing
            ? "#FECACA"
            : b.isLeft
              ? "#FDE68A"
              : LINE_THEME_.BORDER,
        ),
      );
    });
    if (borrowData.count > 5) {
      body.push(
        lineTxt_(
          "...และอีก " +
            (borrowData.count - 5) +
            ' รายการ (แตะปุ่ม "ยืมอยู่" ด้านล่าง)',
          { size: "xxs", color: LINE_THEME_.LIGHT_MUTED, align: "center" },
        ),
      );
    }
  }

  body.push(lineSep_("sm"));
  if (!lowData.count) {
    body.push(
      lineTxt_("✅ สต็อกปกติทุกรายการ (ไม่ต่ำกว่าเกณฑ์ขั้นต่ำ)", {
        size: "xs",
        color: LINE_THEME_.GREEN,
        wrap: true,
      }),
    );
  } else {
    body.push(
      lineTxt_("⚠️ ของใกล้หมด (" + lowData.count + " รายการ)", {
        size: "xs",
        weight: "bold",
        color: LINE_THEME_.AMBER,
      }),
    );
    lowData.items.slice(0, 3).forEach(function (it) {
      body.push({
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        contents: [
          lineTxt_("• " + it.name, {
            size: "xs",
            color: "#1E293B",
            wrap: true,
            flex: 1,
          }),
          linePill_(
            it.total + "/" + it.min,
            it.total <= 0 ? "#FEE2E2" : "#FEF3C7",
            it.total <= 0 ? "#991B1B" : "#92400E",
          ),
        ],
      });
    });
    if (lowData.count > 3) {
      body.push(
        lineTxt_("...และอีก " + (lowData.count - 3) + " รายการ", {
          size: "xxs",
          color: LINE_THEME_.LIGHT_MUTED,
        }),
      );
    }
  }

  const footerRows = [];
  const quickBtns = [];
  if (borrowData.count > 0)
    quickBtns.push(lineBtnMsg_("ยืมอยู่", "!ยืม", "secondary", 1));
  if (flaggedCnt > 0)
    quickBtns.push(lineBtnMsg_("หาย / ลืม", "!หาย", "secondary", 1));
  else if (borrowData.overdueCnt > 0)
    quickBtns.push(lineBtnMsg_("เกิน 7 วัน", "!ค้าง", "secondary", 1));
  else if (lowData.count > 0)
    quickBtns.push(lineBtnMsg_("ใกล้หมด", "!หมด", "secondary", 1));
  if (quickBtns.length) {
    footerRows.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: quickBtns,
    });
  }
  const appBtn = lineBtnUri_(
    "📱 เปิดแอปเบิก-คืน",
    appUrl,
    "primary",
    null,
    LINE_THEME_.BLUE_BTN,
  );
  if (appBtn) footerRows.push(appBtn);

  const alt =
    "สรุป BTT-Tools: กำลังยืม " +
    borrowData.count +
    " · เกิน 7 วัน " +
    borrowData.overdueCnt +
    " · หาย/ลืม " +
    flaggedCnt +
    " · ใกล้หมด " +
    lowData.count;
  return {
    activeCount: borrowData.count,
    lowCount: lowData.count,
    flaggedCount: flaggedCnt,
    overdueCount: borrowData.overdueCnt,
    text: lineTruncate_(textParts.join("\n")),
    flex: lineWrapFlex_(alt, header, body, lineCardFooter_(footerRows)),
  };
}

/** ส่งสรุปรายวันใน 1 ข้อความ (เหมาะกับ Trigger วันละ 1 ครั้ง) */
function sendLineDailySummary(skipIfEmpty) {
  const summary = lineBuildDailySummary_();
  if (
    skipIfEmpty === true &&
    summary.activeCount === 0 &&
    summary.lowCount === 0
  ) {
    Logger.log(
      "ไม่มีรายการยืมค้างและของใกล้หมด -> ข้ามการส่งเพื่อประหยัดโควตา",
    );
    return { ok: true, skipped: true };
  }
  const res = lineSendFlexOrText_(false, "", summary.flex, summary.text);
  Logger.log(JSON.stringify(res));
  return res;
}

// ---------- Hooks สำหรับเรียกจาก Code.gs / BotCommandCenter.gs ----------

function lineFormatItemLine_(it) {
  const code = String(it.code || "-").trim();
  const name = String(it.name || "").trim();
  const qty = lineToNum_(it.qty) || 1;
  const fromBtt = lineToNum_(it.fromBtt);
  const fromTke = lineToNum_(it.fromTke);

  let s =
    "• " + (name ? name + " [" + code + "]" : "[" + code + "]") + " ×" + qty;
  const stockParts = [];
  if (fromBtt > 0) stockParts.push("BTT " + fromBtt);
  if (fromTke > 0) stockParts.push("TKE " + fromTke);
  if (stockParts.length) s += " (" + stockParts.join("/") + ")";
  return s;
}

function lineBuildActionItemsBox_(items) {
  const box = [];
  items.slice(0, 12).forEach(function (it) {
    const code = String(it.code || "-").trim();
    const name = String(it.name || "").trim() || code;
    const qty = lineToNum_(it.qty) || 1;
    const stockParts = [];
    if (lineToNum_(it.fromBtt) > 0)
      stockParts.push("BTT " + lineToNum_(it.fromBtt));
    if (lineToNum_(it.fromTke) > 0)
      stockParts.push("TKE " + lineToNum_(it.fromTke));
    const subStr =
      (name !== code ? code : "") +
      (stockParts.length
        ? (name !== code ? " · " : "") + stockParts.join("/")
        : "");

    const row = [
      {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        alignItems: "flex-start",
        contents: [
          lineTxt_(name, {
            size: "sm",
            weight: "bold",
            color: LINE_THEME_.DARK,
            wrap: true,
            flex: 1,
          }),
          linePill_("×" + qty, "#E2E8F0", "#1E293B"),
        ],
      },
    ];
    if (subStr)
      row.push(
        lineTxt_(subStr, { size: "xxs", color: LINE_THEME_.MUTED, wrap: true }),
      );
    box.push(lineItemCard_(row, LINE_THEME_.CARD_BG, LINE_THEME_.BORDER));
  });
  if (items.length > 12) {
    box.push(
      lineTxt_("...และอีก " + (items.length - 12) + " รายการ", {
        size: "xs",
        color: LINE_THEME_.MUTED,
        align: "center",
      }),
    );
  }
  return box;
}

/** เรียกแจ้งเตือนเบิกอุปกรณ์ (รองรับทั้งชิ้นเดียวและหลายชิ้นในตะกร้า) */
function lineNotifyBorrow_(info) {
  const d = info || {};
  const items = Array.isArray(d.items) && d.items.length ? d.items : [d];
  const site = lineCleanSiteText_(d.project, d.place);
  const nowStr = lineNowText_();
  const remark = String(d.remark || "").trim();
  const appUrl = lineAppUrl_();

  const lines = [
    "📤 เบิกอุปกรณ์ (" + items.length + " รายการ)",
    "เวลา: " + nowStr,
  ];
  if (d.borrower) lines.push("ผู้เบิก: " + d.borrower);
  if (site) lines.push("หน้างาน: " + site);
  if (d.operator && d.operator !== d.borrower)
    lines.push("ผู้บันทึก: " + d.operator);
  lines.push("รายการ:");
  items.slice(0, 30).forEach(function (it) {
    lines.push(lineFormatItemLine_(it));
  });
  if (items.length > 30)
    lines.push("...และอีก " + (items.length - 30) + " รายการ");
  if (remark) lines.push("หมายเหตุ: " + remark);

  const header = lineCardHeader_(
    LINE_THEME_.BLUE,
    "📤 เบิกอุปกรณ์",
    items.length + " รายการ",
    nowStr,
  );
  const body = [];
  if (d.borrower) body.push(lineKvRow_("ผู้เบิก", d.borrower));
  if (site) body.push(lineKvRow_("หน้างาน", site));
  if (d.operator && d.operator !== d.borrower)
    body.push(lineKvRow_("ผู้บันทึก", d.operator));
  body.push(lineSep_("sm"));
  lineBuildActionItemsBox_(items).forEach(function (n) {
    body.push(n);
  });
  if (remark) {
    body.push(
      lineItemCard_(
        [
          lineTxt_("📝 " + remark, {
            size: "xs",
            color: "#475569",
            wrap: true,
          }),
        ],
        "#FFFBEB",
        "#FDE68A",
      ),
    );
  }

  const alt =
    "📤 เบิก " +
    items.length +
    " รายการ" +
    (d.borrower ? " โดย " + d.borrower : "") +
    (site ? " (" + site + ")" : "");
  const footer = lineCardFooter_([
    lineBtnUri_("เปิดแอปเบิก-คืน", appUrl, "link"),
  ]);
  return lineSendFlexOrText_(
    false,
    "",
    lineWrapFlex_(alt, header, body, footer),
    lines.join("\n"),
  );
}

/** เรียกแจ้งเตือนคืนอุปกรณ์ (แยกสีหัวการ์ดแดง/ส้มอัตโนมัติหากมีของหายหรือลืมหน้างาน) */
function lineNotifyReturn_(info) {
  const d = info || {};
  const items = Array.isArray(d.items) && d.items.length ? d.items : [d];
  const nowStr = lineNowText_();
  const remark = String(d.remark || "").trim();
  const appUrl = lineAppUrl_();

  const hasLost =
    remark.indexOf("สงสัยสูญหาย") >= 0 || remark.indexOf("ค้างคืน") >= 0;
  const hasLeft = remark.indexOf("ลืมไว้หน้างาน") >= 0;
  const headColor = hasLost
    ? LINE_THEME_.RED
    : hasLeft
      ? LINE_THEME_.AMBER
      : LINE_THEME_.GREEN;
  const headTitle = hasLost
    ? "🚨 คืนอุปกรณ์ (ไม่ครบ)"
    : hasLeft
      ? "📍 คืนอุปกรณ์ (ลืมของ)"
      : "📥 คืนอุปกรณ์";

  const lines = [
    headTitle + " (" + items.length + " รายการ)",
    "เวลา: " + nowStr,
  ];
  if (d.returner) lines.push("ผู้คืน: " + d.returner);
  if (d.borrower && d.borrower !== d.returner)
    lines.push("ผู้เบิกเดิม: " + d.borrower);
  if (d.project) lines.push("โครงการ: " + d.project);
  if (d.operator && d.operator !== d.returner)
    lines.push("ผู้บันทึก: " + d.operator);
  lines.push("รายการ:");
  items.slice(0, 30).forEach(function (it) {
    lines.push(lineFormatItemLine_(it));
  });
  if (items.length > 30)
    lines.push("...และอีก " + (items.length - 30) + " รายการ");
  if (remark) lines.push("หมายเหตุ: " + remark);

  const header = lineCardHeader_(
    headColor,
    headTitle,
    items.length + " รายการ",
    nowStr,
  );
  const body = [];
  if (d.returner) body.push(lineKvRow_("ผู้คืน", d.returner));
  if (d.borrower && d.borrower !== d.returner)
    body.push(lineKvRow_("ผู้เบิกเดิม", d.borrower));
  if (d.project) body.push(lineKvRow_("โครงการ", d.project));
  if (d.operator && d.operator !== d.returner)
    body.push(lineKvRow_("ผู้บันทึก", d.operator));
  body.push(lineSep_("sm"));
  lineBuildActionItemsBox_(items).forEach(function (n) {
    body.push(n);
  });
  if (remark) {
    body.push(
      lineItemCard_(
        [
          lineTxt_(remark, {
            size: "xs",
            color: hasLost
              ? LINE_THEME_.RED
              : hasLeft
                ? LINE_THEME_.AMBER
                : "#475569",
            weight: hasLost || hasLeft ? "bold" : "regular",
            wrap: true,
          }),
        ],
        hasLost ? "#FEF2F2" : hasLeft ? "#FFFBEB" : LINE_THEME_.SOFT_BG,
        hasLost ? "#FECACA" : hasLeft ? "#FDE68A" : LINE_THEME_.BORDER,
      ),
    );
  }

  const alt =
    headTitle +
    " " +
    items.length +
    " รายการ" +
    (d.returner ? " โดย " + d.returner : "");
  const footer = lineCardFooter_([
    lineBtnUri_("เปิดแอปเบิก-คืน", appUrl, "link"),
  ]);
  return lineSendFlexOrText_(
    false,
    "",
    lineWrapFlex_(alt, header, body, footer),
    lines.join("\n"),
  );
}

// ---------- Smart Index, Deduplication & Intent Router ----------

function lineIsDuplicateEvent_(eventId) {
  if (!eventId) return false;
  const cache = CacheService.getScriptCache();
  const key = "line_ev_" + String(eventId).slice(0, 120);
  if (cache.get(key)) return true;
  cache.put(key, "1", LINE_CFG_.DEDUP_TTL);
  return false;
}

var LINE_SMART_INDEX_MEM_ = null;
var LINE_SMART_INDEX_CACHE_KEY_ = "LINE_SMART_IDX_V2";
var LINE_SMART_INDEX_TTL_SEC_ = 900; // แคชดัชนีจากชีต 15 นาที
var LINE_SMART_THRESHOLD_ = 60; // คะแนนขั้นต่ำที่จะถือว่าเป็นคำถามเครื่องมือ

function lineSmartNorm_(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lineSmartEscapeRe_(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineSmartExtractAssetTerms_(rawName, rawCat, thSet, enSet) {
  var stop = {
    อุปกรณ์: true,
    เครื่อง: true,
    เครื่องมือ: true,
    เครื่องมือช่าง: true,
    ทั่วไป: true,
    ไฟฟ้า: true,
    ไร้สาย: true,
    พกพา: true,
    ดิจิตอล: true,
    อัตโนมัติ: true,
    คุณภาพ: true,
    สำหรับ: true,
    ขนาด: true,
    พร้อม: true,
    กล่อง: true,
    ห้อง: true,
    แผนก: true,
    และ: true,
    หรือ: true,
    ของ: true,
    งาน: true,
    ชุด: true,
    ตัว: true,
    อัน: true,
    ชิ้น: true,
    สีดำ: true,
    สีแดง: true,
    สีขาว: true,
    สีเหลือง: true,
    สีน้ำเงิน: true,
    ใช้ไฟฟ้า: true,
    ไม่ใช้ไฟฟ้า: true,
    เครื่องวัด: true,
    model: true,
    digital: true,
    power: true,
    clamp: true,
    tester: true,
    testers: true,
    earth: true,
    wireless: true,
    portable: true,
    series: true,
    type: true,
    mini: true,
    plus: true,
    pro: true,
    max: true,
    set: true,
    kit: true,
    pcs: true,
    with: true,
    for: true,
    the: true,
    and: true,
    inch: true,
    volt: true,
    watt: true,
    amp: true,
    btt: true,
    tke: true,
    new: true,
    old: true,
    engineer: true,
    engineering: true,
  };

  function addTerm(s) {
    var t = lineSmartNorm_(s);
    if (!t || stop[t] || /^\d+$/.test(t)) return;
    if (t.length < 3 || t.length > 28) return;
    if (/[\u0E00-\u0E7F]/.test(t)) {
      thSet[t] = true;
    } else if (!/^[a-z]{1,2}\d?$/.test(t)) {
      enSet[t] = true;
    }
  }

  var combined = String(rawName || "").trim();
  if (!combined) return;

  var parts = combined.split(/[\s\/\(\)\[\],;:_]+/);
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (!p) continue;
    if (/[a-zA-Z]/.test(p) && p.indexOf("-") >= 0) {
      addTerm(p);
      var sub = p.split("-");
      for (var s = 0; s < sub.length; s++) addTerm(sub[s]);
    } else {
      addTerm(p);
    }
    if (/[\u0E00-\u0E7F]/.test(p)) {
      var trimmed = p
        .replace(/^(?:อุปกรณ์สำหรับ|อุปกรณ์|เครื่องมือ|เครื่อง|ชุด|ตัว)/, "")
        .replace(
          /(?:ดิจิตอล|ไร้สาย|แบบพกพา|พกพา|แรงดันสูง|ขนาดใหญ่|ขนาดเล็ก|อย่างดี|สีแดง|สีดำ|สีขาว|สีน้ำเงิน|สีเหลือง)$/,
          "",
        )
        .trim();
      var chunks = trimmed.split(/(?:และ|หรือ|แบบ|สำหรับ|พร้อม)/);
      for (var c = 0; c < chunks.length; c++) addTerm(chunks[c]);
    }
  }

  var cat = String(rawCat || "")
    .replace(/^\d+[-_\s]*/, "")
    .replace(/\(.*?\)/g, "")
    .trim();
  if (cat && cat.length >= 4 && !stop[lineSmartNorm_(cat)]) {
    addTerm(cat);
  }
}

function lineGetSmartIndex_() {
  if (LINE_SMART_INDEX_MEM_) return LINE_SMART_INDEX_MEM_;

  var cache = null;
  try {
    cache = CacheService.getScriptCache();
    var cached = cache.get(LINE_SMART_INDEX_CACHE_KEY_);
    if (cached) {
      LINE_SMART_INDEX_MEM_ = JSON.parse(cached);
      return LINE_SMART_INDEX_MEM_;
    }
  } catch (cacheErr) {
    Logger.log("SmartIndex cache read error: " + cacheErr);
  }

  var idx = { ids: [], thTerms: [], enTerms: [], borrowers: [] };
  if (typeof CONFIG === "undefined" || !CONFIG.SHEETS) return idx;

  var idSet = {};
  var thSet = {};
  var enSet = {};
  var borrowerSet = {};

  function addBorrower(raw) {
    var nm = lineSmartNorm_(raw);
    if (
      !nm ||
      nm === "-" ||
      nm === "ไม่ระบุ" ||
      nm === "อื่นๆ" ||
      nm === "อื่น ๆ"
    )
      return;
    if (nm.length >= 2 && nm.length <= 40) borrowerSet[nm] = true;

    var stripped = nm
      .replace(/^(?:นาย|นางสาว|น\.ส\.|นาง|คุณ|ช่าง)\s*/, "")
      .trim();
    var firstPart = stripped.split(/\s+/)[0] || "";
    if (firstPart.length >= 3) borrowerSet[firstPart] = true;

    var noHonor = stripped.replace(/^(?:พี่|น้อง)\s*/, "").trim();
    if (noHonor.length >= 4) borrowerSet[noHonor] = true;
  }

  try {
    var ss = lineGetSS_();
    var col = CONFIG.COL;
    var boxCol = typeof col.BOX === "number" ? col.BOX : -1;

    var aSh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
    if (aSh && aSh.getLastRow() >= 2) {
      var aCols = Math.min(
        aSh.getLastColumn(),
        Math.max(col.ID, col.NAME, col.CAT, boxCol) + 1,
      );
      var aRows = aSh
        .getRange(2, 1, aSh.getLastRow() - 1, aCols)
        .getDisplayValues();
      for (var i = 0; i < aRows.length; i++) {
        var r = aRows[i];
        var id = lineSmartNorm_(r[col.ID]).replace(/[\s-]+/g, "");
        if (id.length >= 4) idSet[id] = true;
        if (boxCol >= 0 && boxCol < aCols) {
          var box = lineSmartNorm_(r[boxCol]).replace(/[\s-]+/g, "");
          if (box.length >= 4) idSet[box] = true;
        }
        lineSmartExtractAssetTerms_(r[col.NAME], r[col.CAT], thSet, enSet);
      }
    }

    var bSh = ss.getSheetByName(CONFIG.SHEETS.BORROW);
    if (bSh && bSh.getLastRow() >= 2 && bSh.getLastColumn() >= 7) {
      var bVals = bSh
        .getRange(2, 7, bSh.getLastRow() - 1, 1)
        .getDisplayValues();
      for (var j = 0; j < bVals.length; j++) addBorrower(bVals[j][0]);
    }

    var borrowerSheetName = CONFIG.SHEETS.BORROWERS || "รายชื่อผู้เบิก";
    var rSh = ss.getSheetByName(borrowerSheetName);
    if (rSh && rSh.getLastRow() >= 2) {
      var rVals = rSh
        .getRange(2, 1, rSh.getLastRow() - 1, 1)
        .getDisplayValues();
      for (var k = 0; k < rVals.length; k++) addBorrower(rVals[k][0]);
    }

    idx.ids = Object.keys(idSet);
    idx.thTerms = Object.keys(thSet);
    idx.enTerms = Object.keys(enSet);
    idx.borrowers = Object.keys(borrowerSet).sort(function (a, b) {
      return b.length - a.length;
    });

    LINE_SMART_INDEX_MEM_ = idx;
    if (cache) {
      var payload = JSON.stringify(idx);
      if (payload.length < 90000) {
        cache.put(
          LINE_SMART_INDEX_CACHE_KEY_,
          payload,
          LINE_SMART_INDEX_TTL_SEC_,
        );
      }
    }
  } catch (err) {
    Logger.log("SmartIndex build error: " + err);
  }
  return idx;
}

/** กด Run ฟังก์ชันนี้หลังเพิ่มเครื่องมือ/ชื่อคนใหม่ในชีต เพื่อรีเฟรชแคชทันที */
function lineResetSmartIndexCache() {
  LINE_SMART_INDEX_MEM_ = null;
  try {
    CacheService.getScriptCache().remove(LINE_SMART_INDEX_CACHE_KEY_);
    Logger.log("ล้างแคช SmartIndex เรียบร้อย — กำลังสร้างใหม่...");
  } catch (e) {
    Logger.log("Cache remove warning: " + e);
  }
  var idx = lineGetSmartIndex_();
  Logger.log(
    "รีเฟรชแล้ว: ids=" +
      idx.ids.length +
      ", thTerms=" +
      idx.thTerms.length +
      ", enTerms=" +
      idx.enTerms.length +
      ", borrowers=" +
      idx.borrowers.length,
  );
}

function lineScoreToolQuestion_(text) {
  var raw = String(text || "").trim();
  var norm = lineSmartNorm_(raw);
  if (norm.length < 2 || norm.length > 300)
    return { ok: false, score: 0, reasons: ["len"] };
  if (/^https?:\/\/\S+$/i.test(raw))
    return { ok: false, score: 0, reasons: ["url"] };
  if (/^[\d\s.,!?\-\/]+$/.test(norm))
    return { ok: false, score: 0, reasons: ["num-only"] };

  var score = 0;
  var reasons = [];
  var hasExplicitId = false;

  var actionText = norm.replace(
    /(?:เมื่อคืน|คืนนี้|คืนพรุ่งนี้|คืนวัน[^\s]+|กลางคืน|ค้างคืนที่โรงแรม|ค้างคืนบ้าน|เบิกเงิน|เบิกค่า[^\s]*|คืนเงิน|โอนเงิน|โอนค่า[^\s]*)/g,
    " ",
  );

  if (
    /(?:^|[^a-z0-9])(?:btt[-_\s]?)?(?:tobox|eq|ma|new)[-_\s]?\d{1,5}(?![a-z0-9])/i.test(
      norm,
    ) ||
    /(?:^|[^a-z0-9])(?:btt[-_\s]?)?(?:to[-_]\d{1,5}|to\s?\d{2,5})(?![a-z0-9])/i.test(
      norm,
    )
  ) {
    score += 100;
    hasExplicitId = true;
    reasons.push("code-pattern(+100)");
  }

  var idx = lineGetSmartIndex_();
  if (!hasExplicitId && idx.ids.length) {
    var compactNorm = norm.replace(/[\s-]+/g, "");
    for (var i = 0; i < idx.ids.length; i++) {
      var idKey = idx.ids[i];
      var reId = new RegExp(
        "(?:^|[^a-z0-9])" + lineSmartEscapeRe_(idKey) + "(?![a-z0-9])",
      );
      if (reId.test(compactNorm)) {
        score += 100;
        hasExplicitId = true;
        reasons.push("sheet-id:" + idKey + "(+100)");
        break;
      }
    }
  }

  if (
    typeof lineIsAdviceQuestion_ === "function" &&
    lineIsAdviceQuestion_(raw)
  ) {
    score += 100;
    reasons.push("advice(+100)");
  }

  var strongIntent =
    /(?:ใครยืม|ยืมอะไร|ยืมอยู่|ยืมได้ไหม|ยืมได้มั้ย|ให้ยืมไหม|ให้ยืมมั้ย|เบิกอะไร|ยังไม่คืน|คืนแล้ว(?:หรือ|รึ)?ยัง|คืนหรือยัง|คืนรึยัง|คืน\s*(?:ของ|อุปกรณ์|เครื่องมือ|ตัวนั้น|กล่อง)?\s*(?:แล้ว)?\s*(?:หรือยัง|รึยัง|ยัง)(?=\s*(?:ครับ|ค่ะ|คะ|นะ|อะ|อ่ะ|จ๊ะ|จ้า|พี่|น้อง|ปะ|ป่าว|ไหม|มั้ย|[\s?!.,]*)$)|ค้างคืน|ของหาย|ของลืม|ของขาด|ของใกล้หมด|ใกล้หมดยัง|สต็อกต่ำ|ต้องซื้อเพิ่ม|เหลือกี่|กี่ชิ้น|กี่ตัว|กี่อัน|ซื้อเพิ่ม|เอา.{0,12}ไปไหน|ใครเอา.{0,12}ไป|ครบไหม|ครบมั้ย|ครบมั๊ย|ครบยัง|อยู่ที่ไหน|อยู่กับใคร|เหลือไหม|เหลือมั้ย|เหลือมั๊ย)/i.test(
      actionText,
    );
  var nonToolStrongGuard =
    /(?:คน|มากัน|สมาชิก|ทีม|เงิน|ตังค์|เอกสาร|สลิป|รูป|ไฟล์)\s*(?:ครบ|หาย|อยู่)/i.test(
      norm,
    );
  if (strongIntent && !nonToolStrongGuard) {
    score += 100;
    reasons.push("strong-intent(+100)");
  }

  var domainScore = 0;
  var domainHit = "";

  for (var e = 0; e < idx.enTerms.length; e++) {
    var en = idx.enTerms[e];
    var reEn = new RegExp(
      "(?:^|[^a-z0-9])" + lineSmartEscapeRe_(en) + "(?![a-z0-9])",
    );
    if (reEn.test(norm)) {
      var isModelWithNum = /[a-z].*\d|\d.*[a-z]/.test(en) && en.length >= 4;
      var brandPlusNum = /\d{2,}/.test(norm);
      var pts = isModelWithNum ? 65 : brandPlusNum ? 75 : 50;
      if (pts > domainScore) {
        domainScore = pts;
        domainHit = "en:" + en + "(+" + pts + ")";
      }
      if (domainScore >= 75) break;
    }
  }

  if (domainScore < 65) {
    for (var th = 0; th < idx.thTerms.length; th++) {
      var tt = idx.thTerms[th];
      if (norm.indexOf(tt) >= 0) {
        if (45 > domainScore) {
          domainScore = 45;
          domainHit = "th:" + tt + "(+45)";
        }
        break;
      }
    }
  }

  if (domainScore < 45) {
    var staticDomain =
      /(?:เครื่องมือ|อุปกรณ์|กล่อง|tobox|สต็อก|สต๊อก|stock|สว่าน|โรตารี่|ดอกสว่าน|โฮลซอ|มิเตอร์|แคลมป์|คีม|ไขควง|ประแจ|หกเหลี่ยม|เลื่อย|เจียร|ลูกหมู|ไฟเบอร์|คัตเตอร์|ตู้เชื่อม|เครื่องเชื่อม|หัวแร้ง|ลวดเชื่อม|บันได|นั่งร้าน|สายไฟ|ค้อน|ฆ้อน|บล็อก|ลูกบล็อก|แม่แรง|รอก|รถเข็น|ตลับเมตร|เลเซอร์|ระดับน้ำ|เป่าลม|พัดลม|เครื่องวัด|ตัววัด|ทดสอบ|กราวด์|ฉนวน|เฟส|อุณหภูมิ|ความเร็วรอบ|fluke|dewalt|makita|kyoritsu|megger|kepler|bosch|volth|ryobi|hilti|hikoki|milwaukee|stanley|total|ingco|koken)/i;
    if (staticDomain.test(norm)) {
      domainScore = 45;
      domainHit = "static-domain(+45)";
    }
  }
  if (domainScore > 0) {
    score += domainScore;
    reasons.push(domainHit);
  }

  var borrowerHit = "";
  for (var b = 0; b < idx.borrowers.length; b++) {
    if (norm.indexOf(idx.borrowers[b]) >= 0) {
      score += 35;
      borrowerHit = idx.borrowers[b];
      reasons.push("borrower:" + borrowerHit + "(+35)");
      break;
    }
  }

  if (
    /(?:ยืม|เบิก|คืน|ส่งคืน|ถือ|ค้าง|พัง|เสีย|ชำรุด|หาย|ลืม|สต็อก|สต๊อก|stock|เหลือ|ว่าง|พร้อมใช้|สอบเทียบ|ชาร์จ|เก็บไว้ไหน|เก็บอยู่ไหน|ใช้กี่|มีกี่)/i.test(
      actionText,
    )
  ) {
    score += 35;
    reasons.push("action(+35)");
  }

  if (
    /(?:ไหม|มั้ย|มั๊ย|มั้ง|มั่ง|หรือเปล่า|รึเปล่า|เปล่า|ป่าว|ปะ|หรือยัง|รึยัง|แล้วยัง|ยัง\s*(?:ครับ|ค่ะ|คะ|นะ|อะ|อ่ะ|จ๊ะ|จ้า|พี่|น้อง|[\s?!.,]*)$|อยู่ไหน|ที่ไหน|ใคร|อะไร|ไร|กี่|ไหน|บ้าง|ครบ|เหลือ|มี|เช็ก|เช็ค|ดูให้|ช่วยดู|อยากรู้|ขอทราบ|แนะนำ|ตัวไหน|รุ่นไหน|แบบไหน|เบอร์ไหน|ควรใช้|ต้องใช้|เหมาะ|ไปดี|\?)/i.test(
      norm,
    )
  ) {
    score += 20;
    reasons.push("question(+20)");
  }

  var hasTaskVerb =
    /(?:ตอก|ตะปู|เจาะ|คว้าน|ผนังปูน|คอนกรีต|ขัน|ถอดน็อต|ไขน็อต|สกรู|ตัดเหล็ก|เจียร|ขัด|เชื่อม|บัดกรี|ปอกสาย|ย้ำหางปลา|วัดไฟ|เช็กไฟ|เช็คไฟ|วัดแรงดัน|วัดกระแส|วัดฉนวน|วัดกราวด์|วัดอุณหภูมิ|ปีน|ที่สูง|ติดป้าย|พิมพ์ป้าย|ยกของหนัก)/i.test(
      norm,
    );
  if (hasTaskVerb) {
    if (
      /(?:อะไร|ตัวไหน|รุ่นไหน|แบบไหน|เบอร์ไหน|แนะนำ|เหมาะ|ควรใช้|ต้องใช้|ไปดี)/i.test(
        norm,
      )
    ) {
      score += 65;
      reasons.push("task-advice(+65)");
    } else {
      score += 20;
      reasons.push("task(+20)");
    }
  }

  if (!hasExplicitId) {
    var casualNoise =
      /(?:กินข้าว|สั่งข้าว|ร้านข้าว|อาหารเที่ยง|อาหารเย็น|กาแฟ|ชานม|ก๋วยเตี๋ยว|กี่โมง|เลิกงาน|ถึงบ้าน|กลับบ้าน|รถติด|ฝนตก|ลาป่วย|ลากิจ|พักร้อน|วันหยุด|เงินเดือน|โอนเงิน|โอนแล้ว|โอนค่า|เบิกเงิน|เบิกค่า|คืนเงิน|จ่ายเงิน|ค่าน้ำมัน|ค่าข้าว|ค่าทางด่วน|ค่าไฟ|ค่าเน็ต|ค่าห้อง|ค่าแรง|ค่าส่ง|ค่าปรับ|สลิป|เลขบัญชี|ใบเสร็จ|ใบกำกับ|ใบเสนอราคา|หวย|ผลบอล|ดูหนัง|เล่นเกม|นอนยัง|อาบน้ำ|ตื่นยัง|กล่อง(?:ข้าว|พัสดุ|กระดาษ|โฟม|นม|น้ำ|ขนม|เค้ก|ไปรษณีย์)|ไปส่ง(?:ของ|เอกสาร|พัสดุ)?(?:ที่|ก่อน|แป๊บ))/i;
    if (casualNoise.test(norm)) {
      score -= 90;
      reasons.push("casual-guard(-90)");
    }
  }

  return {
    ok: score >= LINE_SMART_THRESHOLD_,
    score: score,
    hasExplicitId: hasExplicitId,
    borrowerHit: borrowerHit,
    reasons: reasons,
  };
}

function lineIsLikelyToolQuestion_(text) {
  return lineScoreToolQuestion_(text).ok;
}

/** จับคำถามภาพรวมภาษาพูดที่ตอบเป็นการ์ดได้ทันที (0 โควตา AI) */
function lineDetectFastIntent_(text) {
  const norm = lineSmartNorm_(text)
    .replace(/[\?!.,]+/g, "")
    .trim();
  const boxQ =
    /(?:กล่อง|tobox)\s*[-_\s]*(\d+)(?:\s*(?:ของ)?\s*(?:ครบ|มีอะไร|เป็นไง|ว่าง|พร้อม|อยู่ไหน|ไหม|มั้ย|ยัง|บ้าง).*)?$/i.exec(
      norm,
    );
  if (boxQ) return { type: "box", arg: boxQ[1] };

  if (
    /^(?:ตอนนี้)?\s*(?:มี)?\s*(?:ใครยืม|ใครเบิก)(?:ของ|อุปกรณ์|เครื่องมือ|อะไร)?\s*(?:อยู่|บ้าง|อยู่บ้าง)?\s*(?:ครับ|ค่ะ|คะ|นะ)?$/i.test(
      norm,
    )
  ) {
    return { type: "borrow" };
  }
  if (
    /^(?:มี)?\s*(?:ของ|อุปกรณ์)?\s*(?:ใกล้หมด|สต็อกต่ำ|ต้องซื้อเพิ่ม)\s*(?:มีอะไร|อะไรบ้าง|ไหม|มั้ย|บ้าง)?\s*(?:ครับ|ค่ะ|คะ|นะ)?$/i.test(
      norm,
    )
  ) {
    return { type: "low" };
  }
  if (
    /^(?:มี)?\s*(?:ของหาย|ของลืม|อุปกรณ์หาย|รายการหาย|ใครทำของหาย)\s*(?:ไหม|มั้ย|บ้าง|อะไรบ้าง)?\s*(?:ครับ|ค่ะ|คะ|นะ)?$/i.test(
      norm,
    )
  ) {
    return { type: "missing" };
  }
  if (
    /^(?:มี)?\s*(?:ของค้าง|ยืมค้าง|ค้างนาน|ยืมเกิน\s*7\s*วัน|เกิน\s*7\s*วัน|ใครค้างนาน)\s*(?:ไหม|มั้ย|บ้าง|อะไรบ้าง)?\s*(?:ครับ|ค่ะ|คะ|นะ)?$/i.test(
      norm,
    )
  ) {
    return { type: "overdue" };
  }
  return null;
}

// ---------- Webhook Receiver ----------

function handleLineWebhook_(e) {
  const cfg = lineProps_();
  const key = e && e.parameter ? e.parameter.key : "";
  if (!cfg.secret || !lineSafeEqual_(key, cfg.secret)) {
    Logger.log("LINE webhook rejected: secret mismatch");
    return;
  }

  let body;
  try {
    body = JSON.parse((e.postData && e.postData.contents) || "{}");
  } catch (err) {
    Logger.log("LINE webhook bad JSON: " + err);
    return;
  }

  const events = body.events || [];
  for (let i = 0; i < events.length; i++) {
    try {
      lineProcessWebhookEvent_(events[i], cfg);
    } catch (evErr) {
      Logger.log("LINE event error #" + i + ": " + evErr);
    }
  }
}

function lineProcessWebhookEvent_(ev, cfg) {
  if (!ev || lineIsDuplicateEvent_(ev.webhookEventId)) return;

  // 1) ต้อนรับเมื่อเชิญบอทเข้ากลุ่ม หรือเพิ่มเพื่อนใหม่
  if ((ev.type === "join" || ev.type === "follow") && ev.replyToken) {
    const welcome = lineBuildMenuMessage_(true);
    lineSendFlexOrText_(true, ev.replyToken, welcome.flex, welcome.text);
    Logger.log("[HIT " + ev.type + "] welcome card sent");
    return;
  }

  if (ev.type !== "message" || !ev.message || ev.message.type !== "text")
    return;
  if (!ev.replyToken) return;

  const text = String(ev.message.text || "").trim();
  const cmd = text.toLowerCase();
  const isPrivate = !!(ev.source && ev.source.type === "user");
  const explicitBoxMatch = /^(?:!กล่อง|\/box|!box)(?:\s+(.*))?$/i.exec(text);
  const casualBoxMatch =
    /^(?:เช็ก|เช็ค|ดู)?\s*กล่อง\s*((?:tobox[-_\s]*)?\d+)$/i.exec(text) ||
    /^tobox[-_\s]*(\d+)$/i.exec(text);
  const explicitFindMatch = /^(?:!หา|\/find|!ค้น)\s+([\s\S]+)$/i.exec(text);
  const explicitPersonMatch = /^(?:!คน|\/person|!ผู้เบิก)\s+([\s\S]+)$/i.exec(
    text,
  );
  const explicitAiPromptOnly = /^(?:!ถาม|\/ai|!ai|ถามบอท|@บอท)$/i.test(text);
  const explicitAiWithText =
    /^(?:!ถาม|\/ai|!ai|ถามบอท|@บอท|น้องบอท|บอท)\s+([\s\S]+)$/i.exec(text);
  const isGreeting =
    /^(?:สวัสดี|หวัดดี|ดีครับ|ดีค่ะ|ดีคะ|hi|hello)[\s!?.]*$/i.test(text);
  const isTrivial =
    /^(?:ok|okay|k|5+|ฮา+|haha+|ครับ|ค่ะ|คะ|จ้า|โอเค|เค|รับทราบ|ขอบคุณ|ขอบใจ|ได้|ได้เลย|ไม่เป็นไร|ส่งแล้ว|ถึงแล้ว|กลับแล้ว)[\s!?.]*$/i.test(
      text,
    );

  let result = null;
  let plainOnly = "";
  let aiQuestion = "";
  let tag = "";

  // 2) คำสั่งลัดตรงตัว (ตอบกลับเป็นการ์ดทันที ฟรี 0 AI)
  if (
    cmd === "!ช่วย" ||
    cmd === "/help" ||
    cmd === "ช่วย" ||
    cmd === "คำสั่ง" ||
    cmd === "เมนู" ||
    cmd === "เมนูบอท" ||
    cmd === "วิธีใช้" ||
    cmd === "ทำอะไรได้บ้าง" ||
    (isPrivate && isGreeting)
  ) {
    result = lineBuildMenuMessage_(false);
    tag = "cmd-menu";
  } else if (
    cmd === "!ยืม" ||
    cmd === "/borrow" ||
    cmd === "ใครยืมอยู่" ||
    cmd === "ยืมอยู่" ||
    cmd === "ยืมทั้งหมด" ||
    cmd === "รายการยืม" ||
    cmd === "ของที่ยืม" ||
    cmd === "เช็กของยืม" ||
    cmd === "เช็คของยืม" ||
    cmd === "ดูของยืม"
  ) {
    result = lineBuildActiveBorrowsReport_(20, false, false);
    tag = "cmd-borrow";
  } else if (
    cmd === "!ค้าง" ||
    cmd === "/overdue" ||
    cmd === "!เกิน" ||
    cmd === "ค้างนาน" ||
    cmd === "เกิน 7 วัน" ||
    cmd === "ยืมเกิน 7 วัน" ||
    cmd === "เกินกำหนด"
  ) {
    result = lineBuildOverdueReport_(20);
    tag = "cmd-overdue";
  } else if (
    cmd === "!หาย" ||
    cmd === "/missing" ||
    cmd === "!ของหาย" ||
    cmd === "!สูญหาย" ||
    cmd === "!ลืม" ||
    cmd === "ของหาย" ||
    cmd === "รายการหาย" ||
    cmd === "เช็กของหาย" ||
    cmd === "เช็คของหาย" ||
    cmd === "ของลืม"
  ) {
    result = lineBuildMissingReport_(20);
    tag = "cmd-missing";
  } else if (explicitBoxMatch || casualBoxMatch) {
    const rawBox = explicitBoxMatch
      ? String(explicitBoxMatch[1] || "").trim()
      : casualBoxMatch[1];
    if (rawBox) {
      result = lineBuildBoxReport_(rawBox);
      tag = "cmd-box:" + rawBox;
    } else {
      plainOnly = "⚠️ กรุณาระบุเลขกล่อง เช่น กล่อง 1 หรือ TOBOX-1";
      tag = "cmd-box-empty";
    }
  } else if (
    cmd === "!หมด" ||
    cmd === "/low" ||
    cmd === "ของใกล้หมด" ||
    cmd === "ใกล้หมด" ||
    cmd === "รายการใกล้หมด" ||
    cmd === "ต้องซื้อเพิ่ม" ||
    cmd === "เช็กของหมด" ||
    cmd === "เช็คของหมด" ||
    cmd === "สต็อกต่ำ"
  ) {
    result = lineBuildLowStockReport_(20);
    tag = "cmd-low";
  } else if (
    cmd === "!สรุป" ||
    cmd === "/summary" ||
    cmd === "สรุป" ||
    cmd === "สรุปวันนี้" ||
    cmd === "ภาพรวม" ||
    cmd === "เช็กภาพรวม" ||
    cmd === "เช็คภาพรวม"
  ) {
    result = lineBuildDailySummary_();
    tag = "cmd-summary";
  } else if (
    cmd === "!ลิงก์" ||
    cmd === "/app" ||
    cmd === "เปิดแอป" ||
    cmd === "เข้าแอป" ||
    cmd === "เว็บแอป" ||
    cmd === "ขอลิงก์" ||
    cmd === "ลิงก์แอป" ||
    cmd === "เว็บ"
  ) {
    result = lineBuildAppLinkMessage_();
    tag = "cmd-app";
  } else if (cmd === "!id") {
    const src = ev.source || {};
    plainOnly = src.groupId
      ? "Group ID:\n" + src.groupId
      : src.userId
        ? "User ID:\n" + src.userId
        : "ไม่พบ ID";
    tag = "cmd-id";
  } else if (explicitFindMatch) {
    const qFind = explicitFindMatch[1].trim();
    result = lineBuildAssetLookupReport_(qFind);
    if (!result)
      plainOnly = '🔍 ไม่พบอุปกรณ์ที่ตรงกับ "' + qFind + '" ในชีต Asset ครับ';
    tag = "cmd-find:" + qFind;
  } else if (explicitPersonMatch) {
    const qPerson = explicitPersonMatch[1].trim();
    result = lineBuildBorrowerReport_(qPerson);
    tag = "cmd-person:" + qPerson;
  } else if (explicitAiPromptOnly) {
    plainOnly = [
      "🤖 พิมพ์ถามเป็นภาษาพูดได้เลยครับ เช่น",
      "• ประแจมีไหม / TO-104",
      "• พี่โก้ถือไรอยู่",
      "• กล่อง 1 ของครบไหม?",
      "• ตอกตะปูใช้อะไรดี",
    ].join("\n");
    tag = "cmd-ai-help";
  } else if (explicitAiWithText) {
    aiQuestion = String(explicitAiWithText[1] || "").trim();
    tag = "cmd-ai";
  } else if (!isTrivial) {
    // 3) Smart Zero-AI Routing (ตอบภาษาพูดเป็น Flex Card ทันทีโดยไม่เสียโควตา AI)
    const fast = lineDetectFastIntent_(text);
    if (fast) {
      if (fast.type === "box") result = lineBuildBoxReport_(fast.arg);
      else if (fast.type === "borrow")
        result = lineBuildActiveBorrowsReport_(20, false, false);
      else if (fast.type === "low") result = lineBuildLowStockReport_(20);
      else if (fast.type === "missing") result = lineBuildMissingReport_(20);
      else if (fast.type === "overdue") result = lineBuildOverdueReport_(20);
      tag = "fast-" + fast.type;
    } else {
      const scored = lineScoreToolQuestion_(text);
      const isAdvice =
        typeof lineIsAdviceQuestion_ === "function" &&
        lineIsAdviceQuestion_(text);
      const shouldHandle = isPrivate || cfg.replyAllInGroup || scored.ok;

      if (!shouldHandle) {
        Logger.log(
          "[SKIP score=" +
            scored.score +
            '] "' +
            text +
            '" | ' +
            scored.reasons.join(", "),
        );
        return;
      }

      // ถ้าเป็นคำถามแนะนำเครื่องมือ (เช่น "ตอกตะปูใช้อะไรดี") -> ส่งตรงให้ AI
      if (isAdvice) {
        aiQuestion = text;
        tag = "smart-advice-ai";
      } else if (
        !scored.hasExplicitId &&
        scored.borrowerHit &&
        /(?:ถือ|ยืม|เบิก|คืน|ค้าง|เช็ก|เช็ค)/i.test(text)
      ) {
        result = lineBuildBorrowerReport_(scored.borrowerHit);
        tag = "smart-borrower:" + scored.borrowerHit;
      } else {
        // ลองค้นหาในชีต Asset แบบทันที (0 โควตา AI) ก่อน — ไม่เจอค่อยส่งต่อ AI
        const lookup = lineBuildAssetLookupReport_(text);
        if (lookup) {
          result = lookup;
          tag = "smart-lookup";
        } else {
          aiQuestion = text;
          tag = "smart-ai(score=" + scored.score + ")";
        }
      }
    }
  } else {
    Logger.log('[SKIP trivial] "' + text + '"');
    return;
  }

  // 4) ถ้าต้องใช้ AI -> เรียก LineAI.gs แล้วห่อใส่ Flex Card สวยงาม
  if (aiQuestion) {
    if (typeof lineHandleAiQuestion_ === "function") {
      try {
        const aiText =
          String(lineHandleAiQuestion_(aiQuestion) || "").trim() ||
          "AI ไม่ได้ส่งข้อความตอบกลับมาครับ ลองถามใหม่อีกครั้ง";
        result = {
          text: aiText,
          flex: lineBuildAiReplyFlex_(aiQuestion, aiText),
        };
      } catch (aiErr) {
        Logger.log("LINE AI error: " + aiErr);
        plainOnly =
          "ขออภัย ระบบ AI ขัดข้องชั่วคราว ลองพิมพ์ !สรุป หรือ !ยืม เพื่อดูจากชีตโดยตรงได้ครับ";
      }
    } else {
      plainOnly =
        "ยังไม่ได้ติดตั้งฟังก์ชัน lineHandleAiQuestion_ ในไฟล์ LineAI.gs";
    }
  }

  let r = null;
  if (result) {
    r = lineSendFlexOrText_(true, ev.replyToken, result.flex, result.text);
  } else if (plainOnly) {
    r = sendLineReply_(ev.replyToken, plainOnly);
  }
  Logger.log(
    "[HIT " +
      tag +
      '] "' +
      text +
      '" -> ok=' +
      (r && r.ok) +
      " status=" +
      (r && r.status),
  );
  if (r && !r.ok) Logger.log("Reply failed detail: " + JSON.stringify(r));
}

// ---------- ฟังก์ชันสำหรับกด Run ทดสอบและตั้งเวลา ----------

/** เช็ก Script Properties และสถานะ Worker (ไม่เสียโควตา LINE) */
function checkLineSetup() {
  const cfg = lineProps_();
  Logger.log("LINE_WORKER_URL: " + (cfg.workerUrl || "(ว่าง)"));
  Logger.log(
    "LINE_RELAY_SECRET: " +
      (cfg.secret
        ? "ตั้งค่าแล้ว (ยาว " + cfg.secret.length + " ตัว)"
        : "(ว่าง)"),
  );
  Logger.log(
    "LINE_GROUP_ID (GAS override): " +
      (cfg.groupId || "(ไม่ได้ตั้ง — ใช้ Secret บน Worker)"),
  );
  Logger.log("LINE_NOTIFY_ENABLED: " + cfg.enabled);
  Logger.log("LINE_SHOW_QUICK_REPLY: " + cfg.quickReply);
  Logger.log("LINE_REPLY_ALL_IN_GROUP: " + cfg.replyAllInGroup);

  if (!cfg.workerUrl) return;
  const res = UrlFetchApp.fetch(cfg.workerUrl + "/", {
    method: "get",
    muteHttpExceptions: true,
  });
  Logger.log(
    "Worker GET / -> HTTP " +
      res.getResponseCode() +
      " | " +
      res.getContentText(),
  );
}

/** ทดสอบความแม่นยำ Smart Filter กับข้อมูลจริงในชีต (ฟรี) */
function testLineSmartFilter() {
  var samples = [
    "ประแจมีไหม",
    "ประแจ",
    "TO-104",
    "TO-104อยู่ไหน",
    "gm8905เหลือปะ",
    "fluke 376 ว่างมั้ย",
    "ตลับเมตรอยู่ไหนครับ",
    "พี่โก้ คืนของยัง",
    "พี่โก้ถือไรอยู่",
    "พรุ่งนี้ไปเจาะปูน เอาอะไรไปดี",
    "ตอกตะปูใช้อะไรดี",
    "ตอนนี้ใครยืมอะไรอยู่?",
    "กล่อง 1 ของครบไหม?",
    "พี่โก้อยู่ไหน",
    "พี่โก้ กินข้าวยัง",
    "คืนนี้กลับกี่โมง",
    "เบิกค่าน้ำมันยังครับ",
    "กล่องข้าวอยู่ไหน",
  ];
  samples.forEach(function (s) {
    var fast = lineDetectFastIntent_(s);
    var r = lineScoreToolQuestion_(s);
    var q = lineExtractSearchQuery_(s);
    Logger.log(
      (fast ? "[FAST:" + fast.type + "]" : r.ok ? "[PASS ✅]" : "[SKIP ⏭️]") +
        " score=" +
        r.score +
        ' | q="' +
        q +
        '" | "' +
        s +
        '" | ' +
        r.reasons.join(", "),
    );
  });
}

/** ทดสอบระบบค้นหาการ์ดอุปกรณ์ (0 โควตา LINE & AI) */
function testLineLookupPreview() {
  ["ประแจมีไหม", "สว่านเหลือไหม", "TO-104", "มีด"].forEach(function (sample) {
    const r = lineBuildAssetLookupReport_(sample);
    Logger.log('=== "' + sample + '" ===');
    if (!r) {
      Logger.log("(ไม่พบ -> จะส่งต่อให้ AI)");
    } else {
      Logger.log(
        "matched=" +
          r.count +
          ", flexBytes=" +
          lineJsonBytes_(r.flex) +
          "\n" +
          r.text,
      );
    }
  });
}

/** ดูตัวอย่างการ์ดรายบุคคลใน Log (ฟรี) */
function testLineBorrowerPreview() {
  const idx = lineGetSmartIndex_();
  const sample = idx.borrowers[0] || "โก้";
  const r = lineBuildBorrowerReport_(sample);
  Logger.log(
    'borrower="' +
      sample +
      '", count=' +
      r.count +
      ", flexBytes=" +
      lineJsonBytes_(r.flex) +
      "\n\n" +
      r.text,
  );
}

/** ดูตัวอย่างการ์ดยืมค้าง 7+ วันใน Log (ฟรี) */
function testLineOverduePreview() {
  const r = lineBuildOverdueReport_(20);
  Logger.log(
    "overdue=" +
      r.count +
      ", flexBytes=" +
      lineJsonBytes_(r.flex) +
      "\n\n" +
      r.text,
  );
}

/** ดูสรุป + ขนาด Flex JSON ใน Execution Log (ฟรี ไม่เสียโควตา LINE) */
function testLineSummaryPreview() {
  const s = lineBuildDailySummary_();
  Logger.log(
    "active=" +
      s.activeCount +
      ", overdue=" +
      s.overdueCount +
      ", low=" +
      s.lowCount +
      ", flagged=" +
      s.flaggedCount +
      ", flexBytes=" +
      lineJsonBytes_(s.flex) +
      "\n\n" +
      s.text,
  );
}

/** ดูรายการของหาย / ลืมหน้างานใน Log (ฟรี) */
function testLineMissingPreview() {
  const r = lineBuildMissingReport_(20);
  Logger.log(
    "missing=" +
      r.count +
      ", flexBytes=" +
      lineJsonBytes_(r.flex) +
      "\n\n" +
      r.text,
  );
}

/** ดูตัวอย่างการ์ดกล่อง TOBOX-1 ใน Log (ฟรี) */
function testLineBoxPreview() {
  const r = lineBuildBoxReport_("1");
  Logger.log(
    "outs=" +
      r.count +
      ", flexBytes=" +
      lineJsonBytes_(r.flex) +
      "\n\n" +
      r.text,
  );
}

/** ทดสอบส่ง Push การ์ดแดชบอร์ดรูปแบบใหม่เข้ากลุ่ม 1 ข้อความ */
function testLineNotify() {
  const s = lineBuildDailySummary_();
  const res = lineSendFlexOrText_(false, "", s.flex, s.text);
  Logger.log(JSON.stringify(res));
}

/** ทดสอบส่งการ์ดรายการอุปกรณ์ใกล้หมดเข้ากลุ่ม */
function testLineLowStock() {
  const r = lineBuildLowStockReport_(20);
  const res = lineSendFlexOrText_(false, "", r.flex, r.text);
  Logger.log(JSON.stringify(res));
}

/** ทดสอบส่งการ์ดรายการกำลังยืมเข้ากลุ่ม */
function testLineActiveBorrows() {
  const r = lineBuildActiveBorrowsReport_(20, false, false);
  const res = lineSendFlexOrText_(false, "", r.flex, r.text);
  Logger.log(JSON.stringify(res));
}

/** ตั้ง Trigger ส่งสรุปรายวันอัตโนมัติ (08:30 น. เวลาไทย) */
function installLineDailyTrigger() {
  removeLineDailyTrigger();
  ScriptApp.newTrigger("sendLineDailySummary")
    .timeBased()
    .everyDays(1)
    .atHour(8)
    .nearMinute(30)
    .inTimezone(LINE_CFG_.TZ)
    .create();
  Logger.log("ติดตั้ง Trigger sendLineDailySummary เวลา ~08:30 น. เรียบร้อย");
}

/** ลบ Trigger ส่งสรุปรายวันทั้งหมด */
function removeLineDailyTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === "sendLineDailySummary") {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  Logger.log("ลบ Trigger sendLineDailySummary แล้ว " + removed + " รายการ");
}
