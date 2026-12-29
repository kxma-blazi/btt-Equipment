// AdminPanel.gs — ฟังก์ชันเสริมของหน้าควบคุม (ตรวจสิทธิ์ที่เซิร์ฟเวอร์ทุกตัว)

function cpLogs(tk) {
  need_(tk, "ADMIN");
  var sh = getSS_().getSheetByName(CONFIG.SHEETS.LOGS);
  if (!sh || sh.getLastRow() < 2) return [];
  var last = sh.getLastRow(),
    from = Math.max(2, last - 299);
  return sh
    .getRange(from, 1, last - from + 1, 5)
    .getDisplayValues()
    .reverse();
}

function cpStatus(tk) {
  need_(tk, "IT");
  var p = PropertiesService.getScriptProperties();
  // ส่งกลับแค่ว่า "ตั้งแล้วหรือยัง" ไม่ส่งค่าจริง
  return [
    "ADMIN_PASSWORD",
    "IT_PASSWORD",
    "GITHUB_TOKEN",
    "TELEGRAM_TOKEN",
    "TELEGRAM_WEBHOOK_SECRET",
    "AI_API_KEY",
  ].map(function (k) {
    return [k, p.getProperty(k) ? "ตั้งแล้ว" : "ยังไม่ได้ตั้ง"];
  });
}

function cpRun(action, tk) {
  var sess = need_(tk, "IT");
  return withLock_(function () {
    var sh = assetSheet_(),
      n = sh.getLastRow() - 1;
    if (action === "images" && n > 0) {
      sh.getRange(2, CONFIG.COL.IMG + 1, n, 1).setFormula(
        '=IF($D2="","",IMAGE("' +
          ghRawBase_() +
          '"&IF($F2="","",ENCODEURL(TRIM($F2))&"/")&ENCODEURL(TRIM($D2))&"/"&ENCODEURL(TRIM($D2))&".jpg"))',
      );
    } else if (action === "qr" && n > 0) {
      sh.getRange(2, CONFIG.COL.QR + 1, n, 1).setFormula(
        '=IF($D2="","",IMAGE("https://api.qrserver.com/v1/create-qr-code/?size=150x150&data="&ENCODEURL("' +
          appUrl_() +
          '?code="&$D2)))',
      );
    } else if (action === "sheets") {
      borrowSheet_();
      ensureBoxCol_();
      ensureSheet_(CONFIG.SHEETS.CATEGORIES, "หมวดหมู่");
      ensureSheet_(CONFIG.SHEETS.LOCATIONS, "สถานที่");
      ensureSheet_(CONFIG.SHEETS.BORROWERS, "รายชื่อผู้เบิก");
    } else if (action === "cache") {
      cacheBust_();
    } else if (action === "telegram") {
      notifyTelegram_(
        "✅ ทดสอบแจ้งเตือนจากหน้าควบคุม โดย " + escapeHtml_(sess.name),
      );
    } else if (action === "daily") {
      ScriptApp.getProjectTriggers().forEach(function (t) {
        if (t.getHandlerFunction() === "sendDailySummaryTrigger")
          ScriptApp.deleteTrigger(t);
      });
      ScriptApp.newTrigger("sendDailySummaryTrigger")
        .timeBased()
        .everyDays(1)
        .atHour(CONFIG.AI_COMMAND_CENTER.AUTO_REPORT_HOUR || 8)
        .create();
    } else {
      return {
        success: false,
        message: "ทำรายการไม่ได้: ไม่มีข้อมูลหรือไม่รู้จักคำสั่ง",
      };
    }
    logActivity_("IT ซ่อมบำรุง", action, sess.name);
    return { success: true, message: "ดำเนินการแล้ว" };
  });
}

function cpSetPassword(role, newPw, myPw, tk) {
  var sess = need_(tk, "IT");
  if (role !== "ADMIN" && role !== "IT")
    return { success: false, message: "สิทธิ์ไม่ถูกต้อง" };
  if (clean_(myPw) !== pwFor_("IT"))
    return { success: false, message: "รหัส IT ปัจจุบันไม่ถูกต้อง" };
  newPw = clean_(newPw);
  if (newPw.length < 10)
    return { success: false, message: "รหัสใหม่ต้องยาวอย่างน้อย 10 ตัว" };
  if (newPw === pwFor_(role === "IT" ? "ADMIN" : "IT"))
    return { success: false, message: "รหัส ADMIN และ IT ต้องไม่ซ้ำกัน" };
  PropertiesService.getScriptProperties().setProperty(
    role + "_PASSWORD",
    newPw,
  );
  logActivity_("เปลี่ยนรหัสผ่าน", role, sess.name);
  return { success: true, message: "เปลี่ยนรหัส " + role + " แล้ว" };
}
