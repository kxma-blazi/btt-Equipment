// ============================================================
// File: LineAI.gs
// BTT-Tools LINE AI Engine — Promax Super Ultra Edition
// รวม: Config, Retry 429, Advice Mode, Multi-Model Failover,
//      Auto-Heal 400/Empty, Smart Cache, Anti-Typo, Grounding Check,
//      Zero-Quota Shortcuts (ใครยืมอะไร / ชื่อผู้เบิก), และ Test Tools
// ============================================================

var LINE_AI_PROMAX_ = {
  MAX_TOTAL_MS: 15000, // งบเวลารวมกัน LINE replyToken หมดอายุ
  DEFAULT_CACHE_TTL_SEC: 45, // แคชคำตอบซ้ำ 45 วิ (ตั้ง 0 ใน LINE_AI_CACHE_TTL เพื่อปิด)
  MAX_LINE_CHARS: 4500, // กันเกินลิมิต 5,000 ตัวอักษรของ LINE
  MAX_CACHE_CHARS: 9000, // ข้ามการแคชถ้าข้อความยาวเกินไป
  TEMP_FACTUAL: 0.15, // ลดความสุ่ม กันภาษาไทยเพี้ยน/แต่งคำเอง
  TEMP_ADVICE: 0.3, // ให้ยืดหยุ่นขึ้นนิดเดียวสำหรับโหมดแนะนำเครื่องมือ
  CONTEXT_MAX_CHARS: 2200, // จำกัดขนาด Context กันชนเพดาน TPM ของโควตาฟรี
};

// ---------- 1) ตั้งค่าและตัวจัดการ Retry ----------

function lineAiCfg_() {
  var p = PropertiesService.getScriptProperties();
  return {
    url: String(p.getProperty("LINE_AI_URL") || "").trim(),
    key: String(
      p.getProperty("LINE_AI_KEY") || p.getProperty("AI_API_KEY") || "",
    ).trim(),
    model: String(p.getProperty("LINE_AI_MODEL") || "").trim(),
    reasoning: String(p.getProperty("LINE_AI_REASONING") || "").trim(),
  };
}

function lineGetRetryWaitMs_(headers, raw) {
  var rawStr = String(raw || "");
  if (/\b(RPD|TPD|per day)\b/i.test(rawStr)) return 0;

  var h = headers || {};
  var retrySec = null;
  for (var k in h) {
    if (String(k).toLowerCase() === "retry-after") {
      var headerVal = Array.isArray(h[k]) ? h[k][0] : h[k];
      var parsed = parseFloat(headerVal);
      if (!isNaN(parsed)) retrySec = parsed;
      break;
    }
  }

  if (retrySec === null && rawStr) {
    if (/try again in\s+\d+\s*[hd]|try again in\s+\d+\s*m(?!s)/i.test(rawStr))
      return 0;
    var msMatch = rawStr.match(/try again in\s+(\d+(?:\.\d+)?)\s*ms\b/i);
    if (msMatch) {
      retrySec = parseFloat(msMatch[1]) / 1000;
    } else {
      var sMatch = rawStr.match(/try again in\s+(\d+(?:\.\d+)?)\s*s\b/i);
      if (sMatch) retrySec = parseFloat(sMatch[1]);
    }
  }

  // ลองซ้ำเฉพาะกรณีรอไม่เกิน 6 วินาที เพื่อกัน replyToken หมดอายุ
  if (retrySec !== null && retrySec >= 0 && retrySec <= 6) {
    return Math.ceil(retrySec * 1000) + 300;
  }
  return 0;
}

// ---------- 2) โหมดแนะนำเครื่องมือตามลักษณะงาน ----------

var LINE_AI_TASK_SYNONYMS_ = [
  {
    re: /ตอก|ตะปู/i,
    terms: ["ค้อน", "ฆ้อน", "ตะปู", "ปืนยิง", "hammer", "nail"],
  },
  {
    re: /เจาะ|คว้าน|ผนังปูน|คอนกรีต|พุก/i,
    terms: ["สว่าน", "โรตารี่", "ดอกสว่าน", "โฮลซอ", "drill"],
  },
  {
    re: /ขัน|ถอดน็อต|ไขน็อต|สกรู|โบลต์|โบล์ท/i,
    terms: [
      "ไขควง",
      "ประแจ",
      "บล็อก",
      "ลูกบล็อก",
      "หกเหลี่ยม",
      "กระแทก",
      "wrench",
      "socket",
      "driver",
    ],
  },
  {
    re: /ตัด|เจียร|ขัด|ลบคม|บาก/i,
    terms: [
      "หินเจียร",
      "ลูกหมู",
      "เลื่อย",
      "คัตเตอร์",
      "กรรไกร",
      "ไฟเบอร์",
      "grinder",
      "saw",
      "cutter",
    ],
  },
  {
    re: /ปอกสาย|ย้ำหางปลา|หนีบ|จับชิ้นงาน|ดัดลวด/i,
    terms: ["คีม", "ย้ำ", "ปอก", "ล็อค", "ปากกา", "plier", "crimp"],
  },
  {
    re: /เชื่อม|อาร์ค|บัดกรี/i,
    terms: [
      "ตู้เชื่อม",
      "เครื่องเชื่อม",
      "หัวแร้ง",
      "ลวดเชื่อม",
      "หน้ากากเชื่อม",
      "weld",
      "solder",
    ],
  },
  {
    re: /วัดไฟ|เช็กไฟ|เช็คไฟ|กระแส|แรงดัน|โวลต์|แอมป์|โอห์ม|ฉนวน|กราวด์|เฟส|คุณภาพไฟ/i,
    terms: [
      "มิเตอร์",
      "แคลมป์",
      "ทดสอบ",
      "ตรวจจับ",
      "เครื่องวัด",
      "fluke",
      "kyoritsu",
      "megger",
      "kepler",
      "volth",
      "earth",
      "clamp",
      "tester",
      "power",
    ],
  },
  {
    re: /วัดอุณหภูมิ|ความร้อน|ความเร็วรอบ/i,
    terms: ["อุณหภูมิ", "ความเร็วรอบ", "thermometer", "gm8905", "tachometer"],
  },
  {
    re: /วัดระยะ|ความยาว|ระดับน้ำ|ฉาก|ตีเส้น/i,
    terms: [
      "ตลับเมตร",
      "เลเซอร์",
      "ระดับน้ำ",
      "ฉาก",
      "เวอร์เนียร์",
      "tape",
      "level",
    ],
  },
  {
    re: /เป่าลม|เป่าฝุ่น|ระบายอากาศ|ร้อนหน้างาน/i,
    terms: ["เป่าลม", "พัดลม", "blower", "fan"],
  },
  {
    re: /ปีน|ที่สูง|ขึ้นฝ้า|เปลี่ยนหลอด/i,
    terms: ["บันได", "นั่งร้าน", "ladder"],
  },
  {
    re: /ติดป้าย|พิมพ์ป้าย|สติ๊กเกอร์|ลาเบล|แท็ก/i,
    terms: ["ปริ้น", "label", "สติ๊กเกอร์"],
  },
  {
    re: /ยกของหนัก|ขนย้าย|เคลื่อนย้าย|เข็น/i,
    terms: ["แม่แรง", "รอก", "รถเข็น", "สายรัด", "สเตย์", "jack"],
  },
];

function lineIsAdviceQuestion_(question) {
  var q = String(question || "").trim();
  if (!q) return false;
  if (
    /ใช้(?:เครื่องมือ|อุปกรณ์)(?:อะไร|ตัวไหน|รุ่นไหน|แบบไหน|เบอร์ไหน|ดี)|ใช้(?:ตัวไหน|รุ่นไหน|อะไรดี)|แนะนำ(?:เครื่องมือ|อุปกรณ์)/i.test(
      q,
    )
  ) {
    return true;
  }
  var hasTaskVerb =
    /(?:ตอก|ตะปู|เจาะ|คว้าน|ขัน|ถอดน็อต|ไขน็อต|สกรู|ตัด|เจียร|ขัด|เชื่อม|บัดกรี|ปอกสาย|ย้ำหางปลา|วัดไฟ|เช็กไฟ|เช็คไฟ|วัดแรงดัน|วัดกระแส|วัดฉนวน|วัดกราวด์|เป่าลม|เป่าฝุ่น|วัดอุณหภูมิ|วัดความเร็ว|ติดป้าย|พิมพ์ป้าย|ปีน|ที่สูง|ยกของหนัก)/i.test(
      q,
    );
  var asksWhichTool =
    /(?:ใช้อะไร|ใช้ตัวไหน|ใช้รุ่นไหน|ใช้แบบไหน|ใช้เบอร์ไหน|ควรใช้|ต้องใช้|แนะนำ|เหมาะ)/i.test(
      q,
    );
  return hasTaskVerb && asksWhichTool;
}

function lineExpandTaskTerms_(question) {
  var q = String(question || "");
  var out = [];
  for (var i = 0; i < LINE_AI_TASK_SYNONYMS_.length; i++) {
    var rule = LINE_AI_TASK_SYNONYMS_[i];
    if (rule.re.test(q)) {
      for (var j = 0; j < rule.terms.length; j++) {
        var t = rule.terms[j].toLowerCase();
        if (out.indexOf(t) < 0) out.push(t);
      }
    }
  }
  return out;
}

// ---------- 3) แกนหลัก AI (Promax Super Ultra) ----------

function lineAiDetectProvider_(url, model) {
  var u = String(url || "").toLowerCase();
  var m = String(model || "").toLowerCase();
  if (
    u.indexOf("generativelanguage.googleapis.com") >= 0 ||
    m.indexOf("gemini") >= 0
  )
    return "gemini";
  if (u.indexOf("api.groq.com") >= 0) return "groq";
  if (u.indexOf("openrouter.ai") >= 0) return "openrouter";
  if (u.indexOf("api.openai.com") >= 0) return "openai";
  return "custom";
}

function lineAiHost_(url) {
  var m = String(url || "").match(/^https?:\/\/([^\/?#]+)/i);
  return m ? m[1].toLowerCase() : "";
}

function lineAiSplitModels_(raw) {
  var parts = String(raw || "").split(",");
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var s = parts[i].trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

function lineAiBuildEndpoints_() {
  var p = PropertiesService.getScriptProperties();
  var base = lineAiCfg_();

  var missing = [];
  if (!base.url) missing.push("LINE_AI_URL");
  if (!base.key) missing.push("LINE_AI_KEY (หรือ AI_API_KEY)");
  if (!base.model) missing.push("LINE_AI_MODEL");

  var endpoints = [];
  var seen = {};
  function pushEp(url, key, model, reasoning, label) {
    if (!url || !key || !model) return;
    var dedup = url + "|" + model;
    if (seen[dedup]) return;
    seen[dedup] = true;
    endpoints.push({
      label: label,
      url: url,
      key: key,
      model: model,
      reasoning: String(reasoning || "").trim(),
      provider: lineAiDetectProvider_(url, model),
    });
  }

  // ชุดหลัก (รองรับคั่นหลายโมเดลด้วยเครื่องหมาย , ใน LINE_AI_MODEL)
  var primaryModels = lineAiSplitModels_(base.model);
  for (var i = 0; i < primaryModels.length; i++) {
    pushEp(
      base.url,
      base.key,
      primaryModels[i],
      base.reasoning,
      i === 0 ? "primary" : "primary-" + (i + 1),
    );
  }

  // ชุดสำรอง (ไม่บังคับ — ตั้งใน Script Properties เพื่อสลับค่ายอัตโนมัติ)
  var fbUrl =
    String(p.getProperty("LINE_AI_FALLBACK_URL") || "").trim() || base.url;
  var fbModelRaw = String(p.getProperty("LINE_AI_FALLBACK_MODEL") || "").trim();
  var fbReasoning = String(
    p.getProperty("LINE_AI_FALLBACK_REASONING") || "",
  ).trim();
  var fbKey = String(p.getProperty("LINE_AI_FALLBACK_KEY") || "").trim();
  if (!fbKey) {
    if (lineAiDetectProvider_(fbUrl, fbModelRaw) === "gemini") {
      fbKey = String(p.getProperty("GEMINI_API_KEY") || "").trim();
    }
    if (
      !fbKey &&
      lineAiHost_(fbUrl) &&
      lineAiHost_(fbUrl) === lineAiHost_(base.url)
    ) {
      fbKey = base.key;
    }
  }
  if (fbModelRaw) {
    var fbModels = lineAiSplitModels_(fbModelRaw);
    for (var j = 0; j < fbModels.length; j++) {
      pushEp(fbUrl, fbKey, fbModels[j], fbReasoning, "fallback-" + (j + 1));
    }
  }

  return { endpoints: endpoints, missing: missing };
}

function lineAiCacheKey_(mode, question, contextText) {
  var qNorm = String(question || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  var raw = [String(mode || "data"), qNorm, String(contextText || "")].join(
    "\n---\n",
  );
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    raw,
    Utilities.Charset.UTF_8,
  );
  var hex = "";
  for (var i = 0; i < digest.length; i++) {
    hex += ("0" + ((digest[i] + 256) % 256).toString(16)).slice(-2);
  }
  return "LINE_AI_V2_" + hex.slice(0, 40);
}

function lineAiGetCacheTtlSec_() {
  var raw =
    PropertiesService.getScriptProperties().getProperty("LINE_AI_CACHE_TTL");
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return LINE_AI_PROMAX_.DEFAULT_CACHE_TTL_SEC;
  }
  var n = parseInt(String(raw).trim(), 10);
  if (isNaN(n) || n < 0) return LINE_AI_PROMAX_.DEFAULT_CACHE_TTL_SEC;
  return Math.min(n, 300); // สูงสุด 5 นาที กันข้อมูลค้าง
}

function lineAiExtractContent_(json) {
  var choice = (json && json.choices && json.choices[0]) || {};
  var message = choice.message || {};
  var content = message.content;
  var text = "";

  if (Array.isArray(content)) {
    var parts = [];
    for (var i = 0; i < content.length; i++) {
      var part = content[i];
      if (!part) continue;
      if (typeof part === "string") {
        parts.push(part);
      } else if (
        part.type !== "thinking" &&
        part.type !== "reasoning" &&
        part.text
      ) {
        parts.push(String(part.text));
      }
    }
    text = parts.join("");
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }

  return {
    text: text,
    finishReason: String(choice.finish_reason || ""),
    usage: (json && json.usage) || null,
  };
}

function lineCleanAiText_(rawText) {
  var s = String(rawText || "");
  // ตัดบล็อกความคิด <think>...</think> ที่บางโมเดลเผลอส่งปนมา
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "");
  s = s.replace(/<think>[\s\S]*$/gi, "");
  // ตัด Code fence / backtick / Markdown bold & heading
  s = s.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "");
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/\*\*|__/g, "");
  s = s.replace(/^#{1,6}\s*/gm, "");
  // แปลง bullet Markdown (- หรือ *) เป็น • เพื่ออ่านง่ายบน LINE
  s = s.replace(/^\s*[-*]\s+/gm, "• ");
  // จัดระยะบรรทัดและช่องว่าง
  s = s
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (s.length > LINE_AI_PROMAX_.MAX_LINE_CHARS) {
    var cut = s.lastIndexOf("\n", LINE_AI_PROMAX_.MAX_LINE_CHARS - 20);
    if (cut < 1000) cut = LINE_AI_PROMAX_.MAX_LINE_CHARS - 20;
    s = s.slice(0, cut).trim() + "\n...";
  }
  return s;
}

function lineAiFindHallucinatedCodes_(reply, question, contextText) {
  if (!contextText) return [];
  var codeRe =
    /\b(?:btt[-_\s]?to[-_]?\d{1,5}|(?:tobox|to|eq|ma|new)[-_]\d{1,5})\b/gi;
  function normCode(c) {
    return String(c || "")
      .toUpperCase()
      .replace(/[\s_-]+/g, "");
  }

  var known = {};
  var refText = String(contextText || "") + "\n" + String(question || "");
  var refMatches = refText.match(codeRe) || [];
  for (var i = 0; i < refMatches.length; i++) {
    known[normCode(refMatches[i])] = true;
  }

  var replyMatches = String(reply || "").match(codeRe) || [];
  var bad = [];
  var badSeen = {};
  for (var j = 0; j < replyMatches.length; j++) {
    var rawCode = replyMatches[j].toUpperCase();
    var key = normCode(rawCode);
    if (!known[key] && !badSeen[key]) {
      badSeen[key] = true;
      bad.push(rawCode);
    }
  }
  return bad;
}

function lineAiBuildSystemPrompt_(mode) {
  var nowStr = "";
  try {
    nowStr = Utilities.formatDate(
      new Date(),
      "Asia/Bangkok",
      "dd/MM/yyyy HH:mm",
    );
  } catch (e) {
    nowStr = "";
  }

  var baseRules = [
    "คุณเป็นผู้ช่วยจัดการเครื่องมือช่างของระบบ BTT-Tools ในกลุ่ม LINE",
    "เวลาปัจจุบัน (ไทย): " + (nowStr || "ไม่ระบุ"),
    "กฎภาษา: ตอบเป็นภาษาไทยสั้น กระชับ สุภาพ สะกดถูกต้องเป็นธรรมชาติ ห้ามพิมพ์เพี้ยนตามคำที่ผู้ใช้พิมพ์ตก ห้ามใช้คำสแลง และห้ามใช้ Markdown (เช่น **, #, ```)",
    "กฎรูปแบบ: ถ้ามีหลายรายการให้ใช้ • นำหน้าแต่ละรายการ หากข้อมูลมีรหัส ชื่อ จำนวน ผู้เบิก วันที่ หรือสถานที่ ให้คงไว้ตามจริงแบบอ่านง่าย",
    "กฎความถูกต้อง: คัดลอกรหัสอุปกรณ์ ชื่อคน และตัวเลขตามข้อมูลที่ส่งให้แบบตรงเป๊ะ ห้ามเดาหรือแต่งรหัส TO-xxx เองเด็ดขาด",
  ];

  if (mode === "advice") {
    return baseRules
      .concat([
        "โหมดแนะนำเครื่องมือตามลักษณะงาน:",
        "1) แนะนำประเภทเครื่องมือที่เหมาะกับงานตามหลักช่างทั่วไป",
        "2) เทียบกับรายการในคลัง BTT-Tools ที่ส่งให้เท่านั้น แจ้งรหัส ชื่อ สถานะ และที่เก็บ/กล่อง (ถ้าถูกยืมอยู่ให้ระบุชื่อผู้เบิกด้วย)",
        "3) หากยังไม่พบในรายการที่ค้นเจอ ให้บอกตรงๆ ว่ายังไม่พบในข้อมูลที่ค้นได้",
        "4) เสริมข้อควรระวังหรืออุปกรณ์เซฟตี้สั้นๆ 1 บรรทัดเมื่อจำเป็น",
      ])
      .join("\n");
  }

  return baseRules
    .concat([
      "อ้างอิงเฉพาะข้อมูลจริงที่ส่งให้เท่านั้น หากไม่พบข้อมูลให้บอกตรงๆ ว่าไม่พบในระบบ",
    ])
    .join("\n");
}

function lineAiBuildPayload_(ep, systemPrompt, userMsg, mode, opts) {
  var body = {
    model: ep.model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userMsg },
    ],
  };

  var sendReasoning = false;
  if (!opts.dropReasoning && ep.reasoning) {
    // Gemini OpenAI-compat ไม่รองรับค่า 'none' จึงข้ามให้อัตโนมัติ
    if (!(ep.provider === "gemini" && ep.reasoning.toLowerCase() === "none")) {
      body.reasoning_effort = ep.reasoning;
      sendReasoning = true;
    }
  }

  var isReasoningOn = !!(
    sendReasoning && String(body.reasoning_effort).toLowerCase() !== "none"
  );
  body.max_tokens = opts.maxTokens || (isReasoningOn ? 1800 : 900);

  // ลดความสุ่มเฉพาะโมเดลที่ไม่เปิดโหมด reasoning และไม่ใช่โมเดลที่ล็อก/ชนกับ temperature
  var tempBlocked =
    ep.provider === "gemini" || /gpt-oss|o1|o3|r1|deepseek-r/i.test(ep.model);
  var sendTemp = false;
  if (!opts.dropTemp && !isReasoningOn && !tempBlocked) {
    body.temperature =
      mode === "advice"
        ? LINE_AI_PROMAX_.TEMP_ADVICE
        : LINE_AI_PROMAX_.TEMP_FACTUAL;
    sendTemp = true;
  }

  return { body: body, sendReasoning: sendReasoning, sendTemp: sendTemp };
}

function lineAiFriendlyError_(code, raw) {
  var cleanRaw = String(raw || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (code === 429)
    return "โควตา AI ฟรีเต็มชั่วคราว ลองพิมพ์ !สรุป หรือ !ยืม เพื่อดูจากชีตโดยตรงได้ครับ";
  if (code === 401 || code === 403)
    return "API Key ของ AI ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน กรุณาตรวจ Script Properties ครับ";
  if (code === 404)
    return "ไม่พบ Endpoint หรือชื่อโมเดล AI ที่ตั้งไว้ กรุณาตรวจ LINE_AI_URL และ LINE_AI_MODEL ครับ";
  if (code === 0)
    return "เชื่อมต่อ AI ไม่สำเร็จชั่วคราว ลองพิมพ์ !สรุป หรือ !ยืม เพื่อดูจากชีตโดยตรงได้ครับ";
  return "AI ตอบกลับผิดพลาด (" + code + "): " + cleanRaw.slice(0, 140);
}

function lineAskAI_(question, contextText, mode) {
  var startedAt = Date.now();
  var q = String(question || "").trim();
  var ctx = String(contextText || "").trim();
  var aiMode = mode || "data";

  var cfgInfo = lineAiBuildEndpoints_();
  if (!cfgInfo.endpoints.length) {
    var msgMissing = cfgInfo.missing.length
      ? "ยังตั้งค่าไม่ครบใน Script Properties: " + cfgInfo.missing.join(", ")
      : "ตั้งค่า Endpoint/Key ของ AI ไม่สมบูรณ์ กรุณาตรวจ Script Properties ครับ";
    return {
      ok: false,
      status: 0,
      text: msgMissing,
      attempts: 0,
      latencyMs: Date.now() - startedAt,
    };
  }

  // 1) เช็ก Smart Cache (เปลี่ยนอัตโนมัติถ้าข้อมูลชีตเปลี่ยน)
  var cacheTtl = lineAiGetCacheTtlSec_();
  var cache = null;
  var cacheKey = "";
  if (cacheTtl > 0 && q && ctx.length <= LINE_AI_PROMAX_.MAX_CACHE_CHARS) {
    try {
      cache = CacheService.getScriptCache();
      cacheKey = lineAiCacheKey_(aiMode, q, ctx);
      var hit = cache.get(cacheKey);
      if (hit) {
        var parsedHit = JSON.parse(hit);
        if (parsedHit && parsedHit.text) {
          Logger.log(
            "LINE AI CACHE HIT | mode=" +
              aiMode +
              " | model=" +
              (parsedHit.model || "-") +
              " | ms=" +
              (Date.now() - startedAt),
          );
          return {
            ok: true,
            status: 200,
            cached: true,
            text: parsedHit.text,
            model: parsedHit.model || "",
            provider: parsedHit.provider || "",
            unverifiedCodes: parsedHit.unverifiedCodes || [],
            attempts: 0,
            latencyMs: Date.now() - startedAt,
          };
        }
      }
    } catch (cacheReadErr) {
      Logger.log("LINE AI cache read warn: " + cacheReadErr);
    }
  }

  var systemPrompt = lineAiBuildSystemPrompt_(aiMode);
  var userMsg = ctx
    ? "ข้อมูลปัจจุบันจากระบบ:\n" + ctx + "\n\nคำถามจากผู้ใช้:\n" + q
    : q;

  var totalAttempts = 0;
  var lastCode = 0;
  var lastRaw = "";
  var sawEmptyReply = false;
  var eps = cfgInfo.endpoints;

  // 2) วนเรียก Endpoint หลัก -> สำรอง พร้อม Auto-Retry & Auto-Heal
  for (var eIdx = 0; eIdx < eps.length; eIdx++) {
    var ep = eps[eIdx];
    var hasNextEp = eIdx < eps.length - 1;
    var opts = { dropReasoning: false, dropTemp: false, maxTokens: 0 };

    for (var attempt = 0; attempt < 3; attempt++) {
      var remainingMs = LINE_AI_PROMAX_.MAX_TOTAL_MS - (Date.now() - startedAt);
      if (totalAttempts > 0 && remainingMs < 2500) {
        Logger.log(
          "LINE AI time budget reached (" +
            (Date.now() - startedAt) +
            "ms), stop retry.",
        );
        break;
      }

      var built = lineAiBuildPayload_(ep, systemPrompt, userMsg, aiMode, opts);
      var res, code, raw;
      totalAttempts++;
      try {
        res = UrlFetchApp.fetch(ep.url, {
          method: "post",
          contentType: "application/json",
          headers: { Authorization: "Bearer " + ep.key },
          payload: JSON.stringify(built.body),
          muteHttpExceptions: true,
        });
      } catch (fetchErr) {
        lastCode = 0;
        lastRaw = String(fetchErr);
        Logger.log(
          "LINE AI fetch err [" + ep.label + "/" + ep.model + "]: " + fetchErr,
        );
        break; // ลอง endpoint ถัดไปทันที
      }

      code = res.getResponseCode();
      raw = res.getContentText();
      lastCode = code;
      lastRaw = raw;

      // สำเร็จ 2xx
      if (code >= 200 && code < 300) {
        var json;
        try {
          json = JSON.parse(raw);
        } catch (parseErr) {
          Logger.log(
            "LINE AI bad JSON [" + ep.label + "/" + ep.model + "]: " + parseErr,
          );
          break;
        }

        var extracted = lineAiExtractContent_(json);
        var clean = lineCleanAiText_(extracted.text);

        if (!clean) {
          sawEmptyReply = true;
          Logger.log(
            "LINE AI empty [" +
              ep.label +
              "/" +
              ep.model +
              " | finish=" +
              extracted.finishReason +
              " | maxTok=" +
              built.body.max_tokens +
              "]",
          );
          if (
            extracted.finishReason === "length" &&
            opts.maxTokens < 2500 &&
            remainingMs > 5000
          ) {
            opts.maxTokens = 2500;
            continue;
          }
          break; // สลับไปโมเดลถัดไป
        }

        // ตรวจจับรหัสที่ AI อาจแต่งขึ้นเอง
        var unverified = lineAiFindHallucinatedCodes_(clean, q, ctx);
        if (unverified.length) {
          Logger.log(
            "LINE AI WARN unverified codes [" +
              ep.model +
              "]: " +
              unverified.join(", "),
          );
          clean +=
            "\n\n(หมายเหตุ: รหัส " +
            unverified.join(", ") +
            " อาจไม่ตรงกับข้อมูลที่ดึงมารอบนี้ กรุณาเช็ก !ยืม หรือ !สรุป อีกครั้งครับ)";
        }

        var latencyMs = Date.now() - startedAt;
        var tokInfo = extracted.usage
          ? "in=" +
            (extracted.usage.prompt_tokens || 0) +
            "/out=" +
            (extracted.usage.completion_tokens || 0)
          : "tok=?";
        Logger.log(
          "LINE AI OK | " +
            ep.label +
            "/" +
            ep.provider +
            "/" +
            ep.model +
            " | mode=" +
            aiMode +
            " | " +
            latencyMs +
            "ms | att=" +
            totalAttempts +
            " | " +
            tokInfo +
            " | finish=" +
            (extracted.finishReason || "-"),
        );

        // บันทึก Smart Cache
        if (
          cache &&
          cacheKey &&
          clean.length < LINE_AI_PROMAX_.MAX_CACHE_CHARS
        ) {
          try {
            cache.put(
              cacheKey,
              JSON.stringify({
                text: clean,
                model: ep.model,
                provider: ep.provider,
                unverifiedCodes: unverified,
              }),
              cacheTtl,
            );
          } catch (cacheWriteErr) {
            Logger.log("LINE AI cache write warn: " + cacheWriteErr);
          }
        }

        return {
          ok: true,
          status: code,
          cached: false,
          text: clean,
          model: ep.model,
          provider: ep.provider,
          usage: extracted.usage,
          unverifiedCodes: unverified,
          attempts: totalAttempts,
          latencyMs: latencyMs,
        };
      }

      // Auto-Heal 400 (พารามิเตอร์ reasoning_effort หรือ temperature ชนกับโมเดล)
      if (code === 400 && attempt < 2) {
        if (
          built.sendReasoning &&
          !opts.dropReasoning &&
          /reasoning/i.test(raw)
        ) {
          opts.dropReasoning = true;
          Logger.log(
            "LINE AI 400 auto-drop reasoning_effort [" + ep.model + "]",
          );
          continue;
        }
        if (built.sendTemp && !opts.dropTemp && /temperature/i.test(raw)) {
          opts.dropTemp = true;
          Logger.log("LINE AI 400 auto-drop temperature [" + ep.model + "]");
          continue;
        }
      }

      // Rate Limit 429
      if (code === 429) {
        var waitMs = lineGetRetryWaitMs_(res.getHeaders(), raw);
        var maxWait = hasNextEp ? 2000 : 4500;
        Logger.log(
          "LINE AI 429 [" +
            ep.label +
            "/" +
            ep.model +
            " | att=" +
            (attempt + 1) +
            " | waitMs=" +
            waitMs +
            " | hasNext=" +
            hasNextEp +
            "]: " +
            raw.slice(0, 300),
        );
        if (
          attempt === 0 &&
          waitMs > 0 &&
          waitMs <= maxWait &&
          remainingMs > waitMs + 3000
        ) {
          Utilities.sleep(waitMs);
          continue;
        }
        break; // ข้ามไปโมเดลสำรองทันที
      }

      // Server Error ชั่วคราว 5xx
      if (code >= 500 && code < 600) {
        Logger.log(
          "LINE AI HTTP " +
            code +
            " [" +
            ep.label +
            "/" +
            ep.model +
            "]: " +
            raw.slice(0, 300),
        );
        if (attempt === 0 && !hasNextEp && remainingMs > 4000) {
          Utilities.sleep(800);
          continue;
        }
        break;
      }

      // Error อื่นๆ (401/403/404/400 อื่น)
      Logger.log(
        "LINE AI HTTP " +
          code +
          " [" +
          ep.label +
          "/" +
          ep.model +
          "]: " +
          raw.slice(0, 300),
      );
      break;
    }
  }

  var finalText =
    sawEmptyReply && lastCode >= 200 && lastCode < 300
      ? "AI ไม่ได้ส่งข้อความตอบกลับมา (ลองตั้ง LINE_AI_REASONING เป็น none หรือ low)"
      : lineAiFriendlyError_(lastCode, lastRaw);

  return {
    ok: false,
    status: lastCode,
    text: finalText,
    attempts: totalAttempts,
    latencyMs: Date.now() - startedAt,
  };
}

// ---------- 4) ตัวดึงข้อมูลจาก Google Sheets ----------

function lineAiNum_(v) {
  var n = Number(
    String(v === null || v === undefined ? "" : v)
      .replace(/,/g, "")
      .trim(),
  );
  return isNaN(n) ? 0 : n;
}

function lineAiGetSS_() {
  return typeof lineGetSS_ === "function"
    ? lineGetSS_()
    : SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function lineAiExtractBox_(text) {
  var m = String(text || "").match(/(?:tobox|กล่อง)\s*[-_\s]?\s*(\d+)/i);
  return m ? "TOBOX-" + parseInt(m[1], 10) : "";
}

function lineAiKeywords_(question) {
  var cleaned = String(question || "")
    .toLowerCase()
    .replace(/[!?.:,;()\[\]{}"'\/\\]/g, " ")
    .replace(
      /(?:ตอนนี้|ตอนน้|ช่วยเช็ก|เช็กให้หน่อย|ขอดู|อยากรู้|ถามหน่อย|มีใคร|ใครยืม|ยืมอะไร|อยู่ไหน|กี่ชิ้น|ทั้งหมด|หรือไม่|ไหมครับ|มั้ยครับ|ไหม|มั้ย|บ้าง|อะไร|ครับ|ค่ะ|คะ|หน่อย|นะ|ของ|ที่|ใน|มี)/g,
      " ",
    );
  var parts = cleaned.split(/\s+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var w = parts[i].trim();
    if (w.length >= 2 && out.indexOf(w) < 0) out.push(w);
  }
  return out;
}

function lineReadBorrowSnapshot_() {
  var ss = lineAiGetSS_();
  var col = CONFIG.COL;
  var idIdx = typeof col.ID === "number" ? col.ID : 3;
  var nameIdx = typeof col.NAME === "number" ? col.NAME : 4;

  var nameMap = {};
  var aSh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  if (aSh && aSh.getLastRow() >= 2) {
    var aCols = Math.min(aSh.getLastColumn(), Math.max(idIdx, nameIdx) + 1);
    var aRows = aSh
      .getRange(2, 1, aSh.getLastRow() - 1, aCols)
      .getDisplayValues();
    for (var i = 0; i < aRows.length; i++) {
      var aid = idIdx < aCols ? String(aRows[i][idIdx] || "").trim() : "";
      var anm = nameIdx < aCols ? String(aRows[i][nameIdx] || "").trim() : "";
      if (aid) nameMap[aid.toUpperCase()] = anm;
    }
  }

  var knownNames = {};
  var active = [];
  var bSh = ss.getSheetByName(CONFIG.SHEETS.BORROW);
  if (bSh && bSh.getLastRow() >= 2) {
    var bCols = Math.min(15, bSh.getLastColumn());
    var bRows = bSh
      .getRange(2, 1, bSh.getLastRow() - 1, bCols)
      .getDisplayValues();
    for (var j = 0; j < bRows.length; j++) {
      var b = bRows[j];
      var borrower = String(b[6] || "").trim();
      if (borrower && borrower !== "-") knownNames[borrower] = true;

      var code = String(b[1] || "").trim();
      var codeKey = code.toUpperCase();
      var project = String(b[2] || "").trim();
      var retDate = String(b[5] || "").trim();
      var st = String(b[8] || "").trim();
      var bBox = bCols >= 14 ? String(b[13] || "").trim() : "";
      var mode = bCols >= 15 ? String(b[14] || "").trim() : "";
      if (!code && !project && !borrower) continue;
      if (st.indexOf("คืนแล้ว") >= 0 || st.indexOf("ยกเลิก") >= 0) continue;

      var isActive =
        st.indexOf("ยืม") >= 0 ||
        st.indexOf("บางส่วน") >= 0 ||
        st.indexOf("ค้าง") >= 0 ||
        st.indexOf("หาย") >= 0 ||
        st.indexOf("ลืม") >= 0 ||
        (st === "" && (retDate === "" || retDate === "-"));
      if (!isActive) continue;

      var pri =
        mode === "สงสัยสูญหาย"
          ? 0
          : mode === "ค้างคืนจากกล่อง"
            ? 1
            : mode === "ลืมไว้หน้างาน"
              ? 2
              : 3;
      active.push({
        pri: pri,
        code: code || "-",
        name: nameMap[codeKey] || "",
        qty: lineAiNum_(b[3]) || 1,
        date: String(b[4] || "").trim() || "-",
        borrower: borrower || "ไม่ระบุ",
        project: project,
        place: String(b[7] || "")
          .replace(/^'/, "")
          .trim(),
        box: bBox,
        mode: mode,
      });
    }
  }
  active.sort(function (a, b) {
    return a.pri - b.pri;
  });

  var borrowerSheetName =
    CONFIG.SHEETS && CONFIG.SHEETS.BORROWERS
      ? CONFIG.SHEETS.BORROWERS
      : "รายชื่อผู้เบิก";
  var rSh = ss.getSheetByName(borrowerSheetName);
  if (rSh && rSh.getLastRow() >= 2) {
    var rVals = rSh.getRange(2, 1, rSh.getLastRow() - 1, 1).getDisplayValues();
    for (var m = 0; m < rVals.length; m++) {
      var nm = String(rVals[m][0] || "").trim();
      if (nm) knownNames[nm] = true;
    }
  }

  return { nameMap: nameMap, knownNames: knownNames, active: active };
}

function lineBuildAiContext_(question, isAdvice) {
  var ss = lineAiGetSS_();
  var col = CONFIG.COL;
  var boxCol = typeof col.BOX === "number" ? col.BOX : -1;
  var remarkCol = typeof col.REMARK === "number" ? col.REMARK : -1;
  var q = String(question || "").trim();
  var qLower = q.toLowerCase();
  var adviceMode =
    typeof isAdvice === "boolean" ? isAdvice : lineIsAdviceQuestion_(q);
  var wantBox = lineAiExtractBox_(q);
  var keywords = lineAiKeywords_(q);
  var taskTerms = adviceMode ? lineExpandTaskTerms_(q) : [];
  var codeHits = qLower.match(/[a-z]{1,6}-?\d+/g) || [];

  var nameMap = {};
  var assets = [];
  var lows = [];
  var boxMap = {};
  var matched = [];

  // 1) อ่านชีต Asset (ไม่ดึงคอลัมน์ราคาเข้า AI)
  var aSh = ss.getSheetByName(CONFIG.SHEETS.ASSETS);
  if (aSh && aSh.getLastRow() >= 2) {
    var maxNeed =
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
      ) + 1;
    var aCols = Math.min(aSh.getLastColumn(), maxNeed);
    var aRows = aSh
      .getRange(2, 1, aSh.getLastRow() - 1, aCols)
      .getDisplayValues();
    for (var i = 0; i < aRows.length; i++) {
      var r = aRows[i];
      var id = col.ID < aCols ? String(r[col.ID] || "").trim() : "";
      var name = col.NAME < aCols ? String(r[col.NAME] || "").trim() : "";
      if (!id && !name) continue;

      var cat = col.CAT < aCols ? String(r[col.CAT] || "").trim() : "";
      var loc = col.LOC < aCols ? String(r[col.LOC] || "").trim() : "";
      var min = col.MIN < aCols ? lineAiNum_(r[col.MIN]) : 0;
      var btt = col.BTT < aCols ? lineAiNum_(r[col.BTT]) : 0;
      var tke = col.TKE < aCols ? lineAiNum_(r[col.TKE]) : 0;
      var totalStr = col.TOTAL < aCols ? String(r[col.TOTAL] || "").trim() : "";
      var total = totalStr !== "" ? lineAiNum_(totalStr) : btt + tke;
      var status = col.STATUS < aCols ? String(r[col.STATUS] || "").trim() : "";
      var remark =
        remarkCol >= 0 && remarkCol < aCols
          ? String(r[remarkCol] || "").trim()
          : "";
      var box =
        boxCol >= 0 && boxCol < aCols
          ? String(r[boxCol] || "")
              .trim()
              .toUpperCase()
          : "";

      if (id) nameMap[id.toUpperCase()] = name;
      var item = {
        id: id || "-",
        name: name || "-",
        cat: cat,
        loc: loc,
        total: total,
        min: min,
        status: status,
        box: box,
        remark: remark,
      };
      assets.push(item);

      if (min > 0 && total <= min) lows.push(item);

      if (box && /^TOBOX-\d+$/i.test(box)) {
        if (!boxMap[box]) boxMap[box] = { total: 0, ready: 0, items: [] };
        boxMap[box].total++;
        if (status === "พร้อมใช้งาน") boxMap[box].ready++;
        boxMap[box].items.push(item);
      }

      // ให้คะแนนความตรงกับคำถาม + คำพ้องลักษณะงาน
      var score = 0;
      var hay = [id, name, cat, loc, box, status, remark]
        .join(" ")
        .toLowerCase();
      if (wantBox && box === wantBox) score += 10;
      if (wantBox && id.toUpperCase() === wantBox) score += 12;
      for (var c = 0; c < codeHits.length; c++) {
        if (id.toLowerCase().indexOf(codeHits[c]) >= 0) score += 8;
      }
      for (var k = 0; k < keywords.length; k++) {
        if (hay.indexOf(keywords[k]) >= 0) score += 3;
      }
      for (var tt = 0; tt < taskTerms.length; tt++) {
        if (hay.indexOf(taskTerms[tt]) >= 0) score += 4;
      }
      if (score === 0 && name.length >= 3) {
        var nameParts = name.toLowerCase().split(/[\s\/\(\)\-,]+/);
        for (var np = 0; np < nameParts.length; np++) {
          if (nameParts[np].length >= 3 && qLower.indexOf(nameParts[np]) >= 0) {
            score += 2;
            break;
          }
        }
      }
      if (score > 0) matched.push({ score: score, item: item });
    }
  }

  // 2) อ่านชีต BorrowData (เฉพาะรายการที่ยังไม่คืน)
  var active = [];
  var activeByCode = {};
  var bSh = ss.getSheetByName(CONFIG.SHEETS.BORROW);
  if (bSh && bSh.getLastRow() >= 2) {
    var bCols = Math.min(15, bSh.getLastColumn());
    var bRows = bSh
      .getRange(2, 1, bSh.getLastRow() - 1, bCols)
      .getDisplayValues();
    for (var j = 0; j < bRows.length; j++) {
      var b = bRows[j];
      var code = String(b[1] || "").trim();
      var codeKey = code.toUpperCase();
      var project = String(b[2] || "").trim();
      var retDate = String(b[5] || "").trim();
      var borrower = String(b[6] || "").trim();
      var place = String(b[7] || "")
        .replace(/^'/, "")
        .trim();
      var st = String(b[8] || "").trim();
      var bBox = bCols >= 14 ? String(b[13] || "").trim() : "";
      var mode = bCols >= 15 ? String(b[14] || "").trim() : "";
      if (!code && !project && !borrower) continue;
      if (st.indexOf("คืนแล้ว") >= 0 || st.indexOf("ยกเลิก") >= 0) continue;

      var isActive =
        st.indexOf("ยืม") >= 0 ||
        st.indexOf("บางส่วน") >= 0 ||
        st.indexOf("ค้าง") >= 0 ||
        st.indexOf("หาย") >= 0 ||
        st.indexOf("ลืม") >= 0 ||
        (st === "" && (retDate === "" || retDate === "-"));
      if (!isActive) continue;

      var pri =
        mode === "สงสัยสูญหาย"
          ? 0
          : mode === "ค้างคืนจากกล่อง"
            ? 1
            : mode === "ลืมไว้หน้างาน"
              ? 2
              : 3;
      var rec = {
        pri: pri,
        code: code || "-",
        name: nameMap[codeKey] || "",
        qty: lineAiNum_(b[3]) || 1,
        date: String(b[4] || "").trim() || "-",
        borrower: borrower || "ไม่ระบุ",
        project: project,
        place: place,
        box: bBox,
        mode: mode,
      };
      active.push(rec);
      if (codeKey) {
        if (!activeByCode[codeKey]) activeByCode[codeKey] = [];
        activeByCode[codeKey].push(rec);
      }
    }
  }
  active.sort(function (a, b) {
    return a.pri - b.pri;
  });

  // 3) โหมดแนะนำเครื่องมือ (ส่งเฉพาะอุปกรณ์ที่เกี่ยวข้องเพื่อประหยัดโทเคน)
  if (adviceMode) {
    var advLines = [
      "โหมด: แนะนำเครื่องมือสำหรับงาน (อุปกรณ์ทั้งหมดในคลัง " +
        assets.length +
        " รายการ)",
    ];
    if (matched.length) {
      matched.sort(function (a, b) {
        return b.score - a.score;
      });
      advLines.push("\n[อุปกรณ์ในคลัง BTT-Tools ที่อาจใช้กับงานนี้]");
      matched.slice(0, 15).forEach(function (m) {
        var it = m.item;
        var s =
          "- [" +
          it.id +
          "] " +
          it.name +
          " | คงเหลือ: " +
          it.total +
          " | สถานะ: " +
          (it.status || "-") +
          " | ที่เก็บ: " +
          (it.loc || "-");
        if (it.box) s += " | กล่อง: " + it.box;
        if (it.remark) s += " | หมายเหตุ: " + it.remark;
        var holds = activeByCode[String(it.id || "").toUpperCase()] || [];
        if (holds.length) {
          s +=
            " | กำลังยืมโดย: " +
            holds
              .map(function (h) {
                return h.borrower + (h.place ? " (" + h.place + ")" : "");
              })
              .join(", ");
        }
        advLines.push(s);
      });
    } else {
      advLines.push(
        "\n[ผลค้นหาในคลัง BTT-Tools]\n- ไม่พบรายการที่ตรงคำค้น/คำพ้อง",
      );
      if (assets.length) {
        advLines.push("\n[ตัวอย่างรายชื่ออุปกรณ์บางส่วนในคลัง]");
        assets.slice(0, 45).forEach(function (it) {
          advLines.push(
            "- [" + it.id + "] " + it.name + " (" + (it.status || "-") + ")",
          );
        });
      }
    }
    return advLines.join("\n").slice(0, LINE_AI_PROMAX_.CONTEXT_MAX_CHARS);
  }

  // 4) โหมดเช็กสถานะ / ยืม-คืน / สต็อก
  var lines = [];
  lines.push(
    "สรุปภาพรวม: อุปกรณ์ทั้งหมด " +
      assets.length +
      " รายการ | กำลังยืม " +
      active.length +
      " รายการ | ใกล้หมด " +
      lows.length +
      " รายการ",
  );

  if (active.length) {
    lines.push("\n[รายการกำลังยืม/ค้างคืน]");
    active.slice(0, 20).forEach(function (x) {
      var s =
        "- [" +
        x.code +
        "]" +
        (x.name ? " " + x.name : "") +
        " x" +
        x.qty +
        " | ผู้เบิก: " +
        x.borrower +
        " | เบิกเมื่อ: " +
        x.date;
      if (x.project) s += " | โครงการ: " + x.project;
      if (x.place) s += " | สถานที่: " + x.place;
      if (x.box)
        s += " | กล่อง: " + x.box + (x.mode ? " (" + x.mode + ")" : "");
      else if (x.mode) s += " | สถานะพิเศษ: " + x.mode;
      lines.push(s);
    });
    if (active.length > 20)
      lines.push("...และอีก " + (active.length - 20) + " รายการ");
  } else {
    lines.push("\n[รายการกำลังยืม/ค้างคืน]\n- ไม่มีรายการค้างยืม");
  }

  if (lows.length) {
    lines.push("\n[ของใกล้หมด Stock Min]");
    lows.slice(0, 12).forEach(function (it) {
      lines.push(
        "- [" +
          it.id +
          "] " +
          it.name +
          " เหลือ " +
          it.total +
          "/" +
          it.min +
          (it.loc ? " (" + it.loc + ")" : ""),
      );
    });
  }

  var boxKeys = Object.keys(boxMap).sort();
  if (boxKeys.length) {
    lines.push("\n[สรุปกล่องเครื่องมือ]");
    boxKeys.forEach(function (bk) {
      var bx = boxMap[bk];
      lines.push(
        "- " + bk + ": พร้อมใช้ " + bx.ready + "/" + bx.total + " ชิ้น",
      );
    });
  }

  if (matched.length) {
    matched.sort(function (a, b) {
      return b.score - a.score;
    });
    lines.push("\n[อุปกรณ์ที่ตรงกับคำถาม]");
    matched.slice(0, 15).forEach(function (m) {
      var it = m.item;
      lines.push(
        "- [" +
          it.id +
          "] " +
          it.name +
          " | คงเหลือ: " +
          it.total +
          (it.min ? "/" + it.min : "") +
          " | สถานะ: " +
          (it.status || "-") +
          " | ที่เก็บ: " +
          (it.loc || "-") +
          (it.box ? " | กล่อง: " + it.box : ""),
      );
    });
  } else if (
    assets.length &&
    assets.length <= 100 &&
    !/(?:ยืม|เบิก|ถือ|ค้าง|อยู่กับ|ใคร)/i.test(q)
  ) {
    lines.push("\n[รายการอุปกรณ์ทั้งหมด]");
    assets.slice(0, 45).forEach(function (it) {
      lines.push(
        "- [" +
          it.id +
          "] " +
          it.name +
          " | " +
          (it.status || "-") +
          " | ที่เก็บ: " +
          (it.loc || "-"),
      );
    });
  }

  return lines.join("\n").slice(0, LINE_AI_PROMAX_.CONTEXT_MAX_CHARS);
}

// ---------- 5) ทางลัดดึงชีตตรง (0 โควตา AI + ไม่เพี้ยน) ----------

function lineIsGeneralBorrowQuery_(question) {
  var q = String(question || "").trim();
  if (!q) return false;
  if (
    /(?:กล่อง|tobox|ใกล้หมด|สต็อก|สต๊อก|stock|หาย|ลืม|สรุป|to[-_\s]?\d+|btt[-_\s]?to)/i.test(
      q,
    )
  )
    return false;
  return /^(?:(?:ตอนนี้|ตอนน้|ตอนนี|ช่วยเช็ก|ช่วยเช็ค|เช็ก|เช็ค|ขอดู|ดู)\s*){0,3}(?:มี)?ใคร(?:กำลัง)?(?:ยืม|เบิก|ถือ)(?:\s*(?:อะไร|ของ|อุปกรณ์|เครื่องมือ|อยู่|บ้าง|ไว้|ไป)){0,8}\s*(?:ครับ|ค่ะ|คะ|นะ|ปะ|มั้ย|ไหม)?[\s?!]*$/i.test(
    q,
  );
}

function lineFormatBorrowItems_(hits, headerText, includeBorrower) {
  var lines = [headerText];
  hits.slice(0, 15).forEach(function (x) {
    var s =
      "• [" +
      x.code +
      "]" +
      (x.name ? " " + x.name : "") +
      " (" +
      x.qty +
      " ชิ้น)";
    var meta = [];
    if (includeBorrower) meta.push("ผู้เบิก: " + x.borrower);
    if (x.date && x.date !== "-") meta.push("เบิก " + x.date);
    if (x.project) meta.push(x.project);
    else if (x.place) meta.push(x.place);
    if (x.mode) meta.push(x.mode);
    if (meta.length) s += "\n  " + meta.join(" | ");
    lines.push(s);
  });
  if (hits.length > 15)
    lines.push(
      "...และอีก " + (hits.length - 15) + " รายการ (พิมพ์ !ยืม เพื่อดูทั้งหมด)",
    );
  return lines.join("\n");
}

function lineTryGeneralBorrowDirect_() {
  var snap = lineReadBorrowSnapshot_();
  if (!snap.active.length) {
    return "✅ ขณะนี้ไม่มีรายการอุปกรณ์ที่กำลังถูกยืมครับ";
  }
  return lineFormatBorrowItems_(
    snap.active,
    "กำลังยืมอยู่ทั้งหมด " + snap.active.length + " รายการ:",
    true,
  );
}

function lineTryBorrowerDirect_(question) {
  var q = String(question || "").trim();
  if (!q) return "";
  // ถ้าถามหลายเรื่องปนกัน ให้ส่งเข้า AI ตามปกติ
  if (/(?:กล่อง|tobox|ใกล้หมด|สต็อก|สต๊อก|stock|หาย|ลืม|สรุป)/i.test(q))
    return "";
  if (!/(?:ยืม|เบิก|ถือ|ค้าง|อยู่กับ|เอาไป|คืน)/i.test(q)) return "";

  var snap = lineReadBorrowSnapshot_();
  var qNorm = q.toLowerCase().replace(/\s+/g, "");
  var matchedNames = Object.keys(snap.knownNames).filter(function (nm) {
    var nLower = nm.toLowerCase().replace(/\s+/g, "");
    return nLower.length >= 2 && qNorm.indexOf(nLower) >= 0;
  });
  matchedNames.sort(function (a, b) {
    return b.length - a.length;
  });
  if (!matchedNames.length) return "";

  var target = matchedNames[0];
  var targetNorm = target.toLowerCase().replace(/\s+/g, "");
  var hits = snap.active.filter(function (x) {
    return x.borrower.toLowerCase().replace(/\s+/g, "") === targetNorm;
  });

  if (!hits.length) {
    return "ตอนนี้ " + target + " ไม่มีรายการค้างยืมในระบบครับ";
  }
  return lineFormatBorrowItems_(
    hits,
    target + " กำลังยืมอยู่ " + hits.length + " รายการ:",
    false,
  );
}

// ---------- 6) จุดรับคำถามหลักจาก LineNotify.gs ----------

function lineHandleAiQuestion_(question) {
  var q = String(question || "").trim();
  if (!q)
    return "พิมพ์คำถามต่อท้ายได้เลยครับ เช่น !ถาม ตอนนี้ใครยืมของอยู่บ้าง";

  var isAdvice = lineIsAdviceQuestion_(q);
  if (!isAdvice) {
    // ทางลัด 1: คำถามภาพรวม "ใครยืมอะไรอยู่บ้าง" (0 โควตา AI, ไม่เพี้ยน)
    if (lineIsGeneralBorrowQuery_(q)) {
      return lineTryGeneralBorrowDirect_();
    }
    // ทางลัด 2: ถามเฉพาะชื่อผู้เบิก เช่น "พี่โก้ยืมอะไรอยู่" (0 โควตา AI)
    var direct = lineTryBorrowerDirect_(q);
    if (direct) return direct;
  }

  var ctx = lineBuildAiContext_(q, isAdvice);
  var res = lineAskAI_(q, ctx, isAdvice ? "advice" : "data");
  return res.text;
}

// ---------- 7) ฟังก์ชันทดสอบ (ไม่หักโควตา LINE) ----------

function testLineAI() {
  var r = lineAskAI_(
    "ตอนนี้พี่โก้ยืมอะไรอยู่?",
    "- [DT-01] สว่านไฟฟ้า DeWalt x1 | ผู้เบิก: พี่โก้ | สถานที่: งานคลองหกวา",
    "data",
  );
  Logger.log(JSON.stringify(r, null, 2));
}

function testLineAiPromax() {
  var ctx =
    "- [TO-104] เครื่องปริ้น Label1 x1 | ผู้เบิก: พี่โก้ | เบิกเมื่อ: 21/12/2026 | สถานที่: E-gat แม่เมาะ";
  var r1 = lineAskAI_("ตอนน้ใครยืมอะไรอยู่", ctx, "data");
  Logger.log("รอบ 1 (เรียกจริง): " + JSON.stringify(r1, null, 2));
  var r2 = lineAskAI_("ตอนน้ใครยืมอะไรอยู่", ctx, "data");
  Logger.log("รอบ 2 (ควรได้ cached=true): " + JSON.stringify(r2, null, 2));
}

function testLineGeneralBorrow() {
  Logger.log(lineHandleAiQuestion_("ตอนน้ใครยืมอะไร"));
}

function testLineAskReal() {
  Logger.log(
    lineHandleAiQuestion_(
      "ตอนนี้ใครกำลังยืมของอยู่บ้าง และกล่อง 1 มีของครบไหม?",
    ),
  );
}

function testLineAskAdvice() {
  Logger.log(lineHandleAiQuestion_("ต้องการใช้ตอกตะปู ใช้เครื่องมืออะไรดี"));
}
