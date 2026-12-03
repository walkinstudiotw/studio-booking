// ═════════════════════════════════════════════════════════════
// WalkIn 水星錄音室預約 — 同步後端（Google Apps Script）
// ─────────────────────────────────────────────────────────────
// 功能（每 1 分鐘由時間觸發器執行 syncTick）：
//  1. 自動確認「使用時數」的會員預約（驗時數批次、開放時段、衝突）
//  2. 已確認預約 → 建立 Google 日曆事件；取消/婉拒 → 刪除事件；
//     日曆上被手動刪除的系統事件 → 預約改為取消、釋出時段
//  3. 日曆上手動建立的事件 → 匯入為 cal 占用時段（擋預約）
//  4. Email 通知：新申請通知管理員；確認/婉拒通知預約人；
//     客人「取消申請」通知管理員、駁回通知預約人；
//     會員預約在開始前 N 小時以上（後台設定，預設 48）的取消申請自動通過
//  5. 會員線上儲值申請：通知管理員核對；核准／婉拒通知會員
//  另有網頁應用程式入口 doPost：每月場地報表寄信（由本機報表腳本呼叫，見檔案最下方）
//
// ── 部署步驟 ──
// 0) 用【walkinstudiotw@gmail.com】登入 script.google.com 建立專案
//    （GmailApp 以專案擁有者寄信 → 所有通知信會由此帳號寄出）
//    ※ 這是錄音室專用的獨立專案，與會議室（meeting-room）的 Apps Script 分開
// 1) 貼上本檔為 Code.gs，儲存
// 2) 專案設定 → 指令碼屬性（Script Properties）新增 5 筆：
//      FB_EMAIL    = walkinstudiotw@gmail.com      ← Firebase 資料庫管理員（與寄信無關，不要改）
//      FB_PASSWORD = <walkinstudiotw 的 Firebase 登入密碼>
//      FB_API_KEY  = AIzaSyBYowX8BzAMlGE1CjTAKg2y3mZyEbU4StU
//      DB_URL      = https://talkloudpm-default-rtdb.asia-southeast1.firebasedatabase.app
//      ADMIN_EMAIL = <接收「待審核/新會員」通知的信箱>
// 3) 專案設定 → 時區改為 (GMT+08:00) 台北（重要！事件時間依此解讀）
// 4) 日曆：為錄音室另建一個 Google 日曆，把日曆 ID 填到後台「設定」；
//    若日曆不是 walkinstudiotw@gmail.com 自己的，需分享給該帳號並給「進行變更」權限
// 5) 編輯器執行 testConnection 完成授權（Calendar + Gmail + 外部連線），
//    記錄應顯示 settings 內容與日曆名稱
// 6) 執行 installTrigger 安裝每 1 分鐘觸發器
// 7)（選用）場地月報表寄信：見檔案最下方「場地月報表寄信入口」的設定與部署說明
// （日曆 ID 與事件格式存在網頁後台「設定」，此處不用設）
// ═════════════════════════════════════════════════════════════

var ROOT = 'walkin-studio';
var TAG_KEY = 'wkstudio';

function props_() { return PropertiesService.getScriptProperties(); }

// ── Firebase 認證與 REST ──
function getToken_() {
  var cache = CacheService.getScriptCache();
  var t = cache.get('fb_token');
  if (t) return t;
  var p = props_();
  var res = UrlFetchApp.fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + p.getProperty('FB_API_KEY'),
    { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ email: p.getProperty('FB_EMAIL'), password: p.getProperty('FB_PASSWORD'), returnSecureToken: true }) });
  var body = JSON.parse(res.getContentText());
  if (!body.idToken) throw new Error('Firebase 登入失敗: ' + res.getContentText().slice(0, 200));
  cache.put('fb_token', body.idToken, 3000); // 50 分鐘
  return body.idToken;
}
function fetchRetry_(url, opt) { // 網路瞬斷自動重試一次；錯誤訊息不帶 token
  try {
    return UrlFetchApp.fetch(url, opt);
  } catch (e) {
    Utilities.sleep(2000);
    try {
      return UrlFetchApp.fetch(url, opt);
    } catch (e2) {
      throw new Error('Firebase 連線失敗（已重試）：' + String(e2).replace(/\?auth=[^\s"']+/g, '?auth=***'));
    }
  }
}
function fb_(method, path, payload) {
  var url = props_().getProperty('DB_URL') + '/' + ROOT + '/' + path + '.json?auth=' + getToken_();
  var opt = { method: method, muteHttpExceptions: true, contentType: 'application/json' };
  if (payload !== undefined) opt.payload = JSON.stringify(payload);
  var res = fetchRetry_(url, opt);
  if (res.getResponseCode() === 401) { // token 過期重試一次
    CacheService.getScriptCache().remove('fb_token');
    url = props_().getProperty('DB_URL') + '/' + ROOT + '/' + path + '.json?auth=' + getToken_();
    res = fetchRetry_(url, opt);
  }
  if (res.getResponseCode() >= 400) throw new Error('Firebase ' + method + ' ' + path + ' → ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  var txt = res.getContentText();
  return txt ? JSON.parse(txt) : null;
}
var fbGet = function (p) { return fb_('get', p); };
var fbPatch = function (p, o) { return fb_('patch', p, o); };

// ── 小工具 ──
function pad_(n) { return ('0' + n).slice(-2); }
function fmtD_(d) { return d.getFullYear() + '-' + pad_(d.getMonth() + 1) + '-' + pad_(d.getDate()); }
function fmtT_(m) { return pad_(Math.floor(m / 60)) + ':' + pad_(m % 60); }
function dateAt_(dateStr, minutes) {
  var p = dateStr.split('-');
  return new Date(+p[0], +p[1] - 1, +p[2], 0, minutes);
}
function safeKey_(s) { return String(s).replace(/[^A-Za-z0-9_-]/g, ''); }
function renderTpl_(tpl, b) {
  var typeZh = b.kind === 'm' ? '會員' : b.kind === 'v' ? '訪客' : '日曆';
  return String(tpl || '')
    .replace(/\{name\}/g, b.name || '')
    .replace(/\{type\}/g, typeZh)
    .replace(/\{phone\}/g, b.phone || '')
    .replace(/\{code\}/g, b.memberCode || '')
    .replace(/\{note\}/g, b.note || '')
    .replace(/\{show\}/g, b.show || '')
    .replace(/\{date\}/g, b.date || '')
    .replace(/\{time\}/g, fmtT_(b.s) + '–' + fmtT_(b.e));
}

// ── 會員類型（錄音室版本：兩種儲值會員，皆無月額度）──
var MEMBER_TYPES = { program: '新節目儲值', general: '一般方案儲值' };
function memType_(t) { return MEMBER_TYPES[t] ? t : 'general'; }

// ── 時數批次制（與網頁端同一套規則；無每月自動額度，只有手動儲值批次） ──
function buildGrants_(grantsObj) {
  var list = [];
  for (var gid in (grantsObj || {})) {
    var g = grantsObj[gid];
    list.push({ h: g.h, start: g.start, exp: g.exp });
  }
  list.sort(function (a, b) { return a.exp < b.exp ? -1 : 1; });
  return list.map(function (g) { g.remain = g.h; return g; });
}
function allocate_(grants, uses) { // uses: [{date,h,c}] 依 c 排序
  uses.sort(function (a, b) { return (a.c || 0) - (b.c || 0); });
  uses.forEach(function (u) {
    var need = u.h;
    for (var i = 0; i < grants.length && need > 0; i++) {
      var g = grants[i];
      if (g.start > u.date || g.exp < u.date || g.remain <= 0) continue; // 負數批次（扣除調整）不參與抵扣
      var take = Math.min(need, g.remain);
      g.remain -= take; need -= take;
    }
  });
  return grants;
}
function availFor_(grants, date) {
  return grants.filter(function (g) { return g.start <= date && date <= g.exp; })
    .reduce(function (a, g) { return a + g.remain; }, 0);
}

// ═══════════ 主流程 ═══════════
function syncTick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return;
  try {
    var settings = fbGet('settings') || {};
    var bookings = fbGet('bookings') || {};
    var schedule = fbGet('schedule') || {};
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var windowDays = settings.bookingWindowDays || 30;
    var windowEnd = new Date(today); windowEnd.setDate(windowEnd.getDate() + windowDays + 1);
    var upd = {}; // 多路徑 patch（相對 ROOT）

    processApplications_(settings, upd);
    autoConfirmMembers_(settings, bookings, schedule, today, upd);
    autoApproveCancels_(settings, bookings, schedule, upd);
    pushToCalendar_(settings, bookings, today, upd);
    importBusyBlocks_(settings, schedule, today, windowEnd, upd);
    sendNotifications_(settings, bookings, upd);
    notifyTopups_(settings, upd);

    upd['meta/lastSyncAt'] = Date.now();
    upd['meta/lastError'] = null;
    fbPatch('', upd);
  } catch (err) {
    try { fbPatch('meta', { lastError: String(err), lastErrorAt: Date.now() }); } catch (e2) {}
    throw err;
  } finally {
    lock.releaseLock();
  }
}

// 0) 邀請連結 → 自動開通會員
var SITE_URL = 'https://walkinstudiotw.github.io/studio-booking/';
var CANCEL_NOTIFY = 'walkinstudiotw@gmail.com'; // 取消通知收件人
function processApplications_(settings, upd) {
  var apps = fbGet('applications') || {};
  var any = false; for (var k in apps) { any = true; break; }
  if (!any) return;
  var invites = fbGet('invites') || {};
  var members = fbGet('members') || {};
  var index = fbGet('memberIndex') || {};
  var adminMail = props_().getProperty('ADMIN_EMAIL') || props_().getProperty('FB_EMAIL');
  var room = settings.roomName || '錄音室';
  for (var token in apps) {
    var app = apps[token];
    var inv = invites[token];
    if (!inv || inv.usedBy || !app.name || !app.phone) { upd['applications/' + token] = null; continue; }
    var phoneKey = String(app.phone).replace(/\D/g, '');
    if (!phoneKey) { upd['applications/' + token] = null; continue; }
    if (index[phoneKey]) { // 手機已屬於既有會員 → 交人工處理
      GmailApp.sendEmail(adminMail, '【' + room + '】會員申請聯絡電話重複：' + app.name,
        '申請人 ' + app.name + '（' + app.phone + '）' + (app.show ? '、節目「' + app.show + '」' : '') + ' 的聯絡電話與既有會員 ' + index[phoneKey] + ' 相同，請手動處理。\n邀請備註：' + (inv.note || '—'), { name: room });
      upd['invites/' + token + '/usedBy'] = 'conflict';
      upd['applications/' + token] = null;
      continue;
    }
    var code = 'M' + Date.now().toString(36).toUpperCase();
    while (members[code]) code = 'M' + (Date.now() + Math.floor(Math.random() * 1e6)).toString(36).toUpperCase();
    var type = memType_(inv.type);
    var quota = 0; // 無月額度
    var show = String(app.show || '').slice(0, 100); // 節目名稱（加入頁選填）→ 會員預約時自動帶入
    upd['members/' + code] = { name: app.name, phone: app.phone, email: app.email || '', show: show, quota: quota, active: true, type: type, createdAt: Date.now() };
    upd['membersPublic/' + code] = { name: app.name, show: show, quota: quota, active: true, type: type };
    upd['memberIndex/' + phoneKey] = code;
    upd['invites/' + token + '/usedBy'] = code;
    upd['applications/' + token] = null;
    members[code] = {}; index[phoneKey] = code;
    var typeZh = MEMBER_TYPES[type] + '會員';
    GmailApp.sendEmail(adminMail, '【' + room + '】新會員已開通：' + app.name,
      '節目名稱：' + (show || '—') + '\n聯絡人：' + app.name + '\n聯絡電話：' + app.phone + '\nEmail：' + (app.email || '—') +
      '\n類型：' + typeZh + '（請記得為其儲值時數）' +
      '\n編號：' + code + '\n邀請備註：' + (inv.note || '—'), { name: room });
    if (app.email) {
      GmailApp.sendEmail(app.email, '【' + room + '】會員開通完成',
        app.name + ' 您好，\n\n您的' + typeZh + '已開通！\n\n預約方式：前往 ' + SITE_URL +
        ' 的「會員專區」，輸入您的聯絡電話（手機號碼）即可查詢可用時數並預約。\n\n' + room + ' 敬上', { name: room });
    }
  }
}

// 1b) 會員預約的取消申請：開始前 N 小時以上（settings.cancelAutoHours，預設 48；0＝關閉）自動通過
//     訪客單（匯款，涉及退款）一律留給後台人工審核。
//     直接改寫記憶體中的 bookings／schedule，讓同一輪的日曆刪除與取消通知一併處理。
function autoApproveCancels_(settings, bookings, schedule, upd) {
  var hrs = settings.cancelAutoHours;
  hrs = (hrs === undefined || hrs === null || isNaN(+hrs)) ? 48 : Math.max(0, +hrs);
  if (hrs <= 0) return;
  var now = Date.now();
  for (var id in bookings) {
    var b = bookings[id];
    if (b.status !== 'confirmed' || b.kind !== 'm' || !b.cancelReq) continue;
    // 申請時間由客人端寫入，只在與現在相差 10 分鐘內時採信（避免竄改成較早時間），否則以處理當下為準
    var at = +b.cancelReq.at || now;
    var eff = (at <= now && now - at <= 10 * 60000) ? at : now;
    if (dateAt_(b.date, b.s).getTime() - eff < hrs * 3600000) continue;
    upd['bookings/' + id + '/status'] = 'cancelled';
    upd['schedule/' + b.date + '/' + id] = null;
    if (b.memberCode) upd['memberBookings/' + b.memberCode + '/' + b.date.slice(0, 7) + '/' + id + '/st'] = 'cancelled';
    b.status = 'cancelled';
    b.autoCancelled = true; // 僅本輪記憶體使用（通知信標註），不寫回資料庫
    if (schedule[b.date]) delete schedule[b.date][id];
  }
}

// 1) 自動確認會員「使用時數」預約
function autoConfirmMembers_(settings, bookings, schedule, today, upd) {
  var pend = [];
  for (var id in bookings) {
    var b = bookings[id];
    // 會員預約一律自動確認（含匯款單；匯款收款由後台「已收款」勾選內部對帳）
    if (b.status === 'pending' && b.kind === 'm') pend.push({ id: id, b: b });
  }
  if (!pend.length) return;
  pend.sort(function (a, b) { return (a.b.createdAt || 0) - (b.b.createdAt || 0); });
  var members = fbGet('members') || {};
  var grantsAll = fbGet('memberGrants') || {};
  var dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  // 已確認的時數用量（依會員彙整）
  var confirmedUses = {}; // code -> [{date,h,c}]
  for (var bid in bookings) {
    var bb = bookings[bid];
    if (bb.memberCode && bb.payMethod !== 'transfer' && bb.status === 'confirmed')
      (confirmedUses[bb.memberCode] = confirmedUses[bb.memberCode] || []).push({ date: bb.date, h: (bb.e - bb.s) / 60, c: bb.createdAt || 0 });
  }
  pend.forEach(function (item) {
    var id = item.id, b = item.b, code = b.memberCode;
    var ym = b.date.slice(0, 7);
    var reason = null;
    var mem = members[code];
    if (!mem || mem.active === false) reason = '會員不存在或已停用';
    // 開放時段
    if (!reason) {
      var d = new Date(b.date + 'T00:00:00');
      var oh = ((settings.openHours || {}).member || {})[dayKeys[d.getDay()]];
      if (!oh || b.s < oh[0] * 60 || b.e > oh[1] * 60) reason = '不在會員開放時段內';
    }
    // 衝突（confirmed / cal）
    if (!reason) {
      var ents = schedule[b.date] || {};
      for (var sid in ents) {
        if (sid === id) continue;
        var ev = ents[sid];
        if (ev.st !== 'confirmed' && ev.k !== 'cal') continue;
        if (b.s < ev.e && b.e > ev.s) { reason = '時段已被其他預約占用'; break; }
      }
    }
    // 時數批次（儲值會員無月額度）；匯款單不扣時數、免檢核
    if (!reason && b.payMethod !== 'transfer') {
      var grants = allocate_(buildGrants_(grantsAll[code]), (confirmedUses[code] || []).slice());
      var avail = availFor_(grants, b.date);
      var need = (b.e - b.s) / 60;
      if (need > avail) reason = '可用時數不足（剩 ' + avail + ' 小時）';
    }
    if (reason) {
      upd['bookings/' + id + '/status'] = 'rejected';
      upd['bookings/' + id + '/rejectReason'] = reason;
      upd['schedule/' + b.date + '/' + id] = null;
      upd['memberBookings/' + code + '/' + ym + '/' + id + '/st'] = 'rejected';
      b.status = 'rejected'; b.rejectReason = reason;
    } else {
      upd['bookings/' + id + '/status'] = 'confirmed';
      upd['schedule/' + b.date + '/' + id + '/st'] = 'confirmed';
      upd['memberBookings/' + code + '/' + ym + '/' + id + '/st'] = 'confirmed';
      b.status = 'confirmed';
      if (b.payMethod !== 'transfer') // 匯款單不占時數
        (confirmedUses[code] = confirmedUses[code] || []).push({ date: b.date, h: (b.e - b.s) / 60, c: b.createdAt || 0 });
      // 佔位供本輪後續衝突檢查
      (schedule[b.date] = schedule[b.date] || {})[id] = { s: b.s, e: b.e, st: 'confirmed', k: 'm' };
    }
  });
}

// 2) 已確認 → 日曆事件；取消/婉拒 → 刪事件；日曆端刪除 → 預約取消
function pushToCalendar_(settings, bookings, today, upd) {
  var calId = ((settings.calendar || {}).calendarId || '').trim();
  if (!calId) return;
  var cal = CalendarApp.getCalendarById(calId);
  if (!cal) throw new Error('找不到日曆：' + calId + '（請確認此帳號有該日曆的編輯權限）');
  var titleTpl = (settings.calendar || {}).eventTitle || '【預約】{name}（{type}）';
  var descTpl = (settings.calendar || {}).eventDesc || '';
  var tStr = fmtD_(today);
  // ⚠️ 事件查詢一律用 cal.getEventById（日曆範圍內）。
  // CalendarApp.getEventById 只查「已加入帳號日曆清單」的日曆，共用日曆沒加入清單時
  // 會永遠回 null → 曾導致已確認預約被誤判「日曆端已刪除」而自動取消。
  var calMissing = fbGet('meta/calMissing') || {};
  for (var id in bookings) {
    var b = bookings[id];
    if (b.status === 'confirmed' && !b.calEventId && b.date >= tStr) {
      var ev = cal.createEvent(renderTpl_(titleTpl, b), dateAt_(b.date, b.s), dateAt_(b.date, b.e),
        { description: renderTpl_(descTpl, b) });
      ev.setTag(TAG_KEY, id);
      upd['bookings/' + id + '/calEventId'] = ev.getId();
    } else if ((b.status === 'cancelled' || b.status === 'rejected') && b.calEventId) {
      try { var old = cal.getEventById(b.calEventId); if (old) old.deleteEvent(); } catch (e) {}
      upd['bookings/' + id + '/calEventId'] = null;
    } else if (b.status === 'confirmed' && b.calEventId && b.date >= tStr) {
      var exist = null;
      try { exist = cal.getEventById(b.calEventId); } catch (e) {}
      if (!exist) {
        // 保險：連續兩輪（≥10 分鐘）都找不到才視為「日曆端已刪除」→ 取消，避免 API 偶發 null 誤殺
        if (calMissing[id]) {
          upd['bookings/' + id + '/status'] = 'cancelled';
          upd['bookings/' + id + '/calEventId'] = null;
          upd['schedule/' + b.date + '/' + id] = null;
          if (b.memberCode) upd['memberBookings/' + b.memberCode + '/' + b.date.slice(0, 7) + '/' + id + '/st'] = 'cancelled';
          b.status = 'cancelled';
          upd['meta/calMissing/' + id] = null;
        } else {
          upd['meta/calMissing/' + id] = Date.now();
        }
      } else if (calMissing[id]) {
        upd['meta/calMissing/' + id] = null; // 又找得到了 → 清除標記
      }
    }
  }
}

// 3) 日曆手動事件 → cal 占用時段（全窗掃描、冪等替換）
function importBusyBlocks_(settings, schedule, today, windowEnd, upd) {
  var calId = ((settings.calendar || {}).calendarId || '').trim();
  if (!calId) return;
  var cal = CalendarApp.getCalendarById(calId);
  if (!cal) return;
  var events = cal.getEvents(today, windowEnd);
  var desired = {}; // date -> {calKey:{s,e,st,k}}
  events.forEach(function (ev) {
    if (ev.getTag(TAG_KEY)) return; // 系統自建事件
    var st = ev.getStartTime(), en = ev.getEndTime();
    var key = 'cal_' + safeKey_(ev.getId()).slice(0, 40);
    if (ev.isAllDayEvent()) {
      var d0 = new Date(st); d0.setHours(0, 0, 0, 0);
      var dEnd = new Date(en); // 全天事件結束為次日 0:00
      for (var d = new Date(d0); d < dEnd && d < windowEnd; d.setDate(d.getDate() + 1)) {
        (desired[fmtD_(d)] = desired[fmtD_(d)] || {})[key + '_' + fmtD_(d).replace(/-/g, '')] = { s: 0, e: 1440, st: 'confirmed', k: 'cal' };
      }
      return;
    }
    // 一般（可能跨日）事件：逐日切割
    var cur = new Date(st); cur.setHours(0, 0, 0, 0);
    while (cur < en && cur < windowEnd) {
      var dayStart = new Date(cur);
      var dayEndM = 1440;
      var sM = (fmtD_(dayStart) === fmtD_(st)) ? st.getHours() * 60 + st.getMinutes() : 0;
      var eM = (fmtD_(dayStart) === fmtD_(en)) ? en.getHours() * 60 + en.getMinutes() : dayEndM;
      if (eM > sM) {
        var kk = key + (fmtD_(st) === fmtD_(en) ? '' : '_' + fmtD_(dayStart).replace(/-/g, ''));
        (desired[fmtD_(dayStart)] = desired[fmtD_(dayStart)] || {})[kk] = { s: sM, e: eM, st: 'confirmed', k: 'cal' };
      }
      cur.setDate(cur.getDate() + 1);
    }
  });
  // 差異比對：窗內既有 cal 項 vs desired
  var tStr = fmtD_(today), wStr = fmtD_(windowEnd);
  for (var date in schedule) {
    if (date < tStr || date > wStr) continue;
    for (var sid in schedule[date]) {
      if (schedule[date][sid].k !== 'cal') continue;
      var want = (desired[date] || {})[sid];
      if (!want) upd['schedule/' + date + '/' + sid] = null; // 日曆上已移除/移動
    }
  }
  for (var dd in desired) {
    for (var kk2 in desired[dd]) {
      var cur2 = (schedule[dd] || {})[kk2];
      var w = desired[dd][kk2];
      if (!cur2 || cur2.s !== w.s || cur2.e !== w.e) upd['schedule/' + dd + '/' + kk2] = w;
    }
  }
}

// 5) 會員線上儲值申請：新申請通知管理員；核准／婉拒通知會員
function notifyTopups_(settings, upd) {
  var topups = fbGet('topups') || {};
  var any = false; for (var k in topups) { var t0 = topups[k]; if ((t0.status === 'pending' && !t0.adminNotifiedAt) || ((t0.status === 'approved' || t0.status === 'rejected') && !t0.userNotifiedAt)) { any = true; break; } }
  if (!any) return;
  var adminMail = props_().getProperty('ADMIN_EMAIL') || props_().getProperty('FB_EMAIL');
  var room = settings.roomName || '錄音室';
  var members = fbGet('members') || {};
  for (var id in topups) {
    var t = topups[id];
    var typeZh = (MEMBER_TYPES[t.type] || MEMBER_TYPES.general) + '方案';
    var line = typeZh + ' ' + t.hours + ' 小時・應收 NT$' + t.amount + (t.invTaxId ? '（含 5% 稅）' : '') + '・末五碼 ' + (t.payLast5 || '—');
    var invTxt = t.invTaxId ? '\n發票：' + (t.invTitle || '') + '　統編 ' + t.invTaxId : '';
    if (t.status === 'pending' && !t.adminNotifiedAt) {
      GmailApp.sendEmail(adminMail, '【' + room + '】儲值申請待核對：' + (t.name || t.code),
        '會員：' + (t.name || '') + '（' + t.code + '）\n' + line + invTxt + '\n\n請至後台「待審核 → 儲值申請」核對款項後核准入帳。', { name: room });
      upd['topups/' + id + '/adminNotifiedAt'] = Date.now();
    }
    if ((t.status === 'approved' || t.status === 'rejected') && !t.userNotifiedAt) {
      var mail = (members[t.code] || {}).email || '';
      if (mail) {
        if (t.status === 'approved') {
          GmailApp.sendEmail(mail, '【' + room + '】儲值已入帳：' + t.hours + ' 小時',
            (t.name || '') + ' 您好，\n\n您的儲值申請已核准，' + t.hours + ' 小時已入帳：\n\n　' + line + invTxt + '\n\n前往 ' + SITE_URL + ' 的「會員專區」即可查看可用時數與到期日並預約。\n\n' + room + ' 敬上', { name: room });
        } else {
          GmailApp.sendEmail(mail, '【' + room + '】儲值申請未通過',
            (t.name || '') + ' 您好，\n\n很抱歉，您的儲值申請未能通過：\n\n　' + line + '\n　原因：' + (t.rejectReason || '款項核對未通過') + '\n\n如有匯款，我們將與您聯繫；如有疑問請直接與我們聯繫。\n\n' + room + ' 敬上', { name: room });
        }
      }
      upd['topups/' + id + '/userNotifiedAt'] = Date.now();
    }
  }
}

// 4) Email 通知
function sendNotifications_(settings, bookings, upd) {
  var adminMail = props_().getProperty('ADMIN_EMAIL') || props_().getProperty('FB_EMAIL');
  var room = settings.roomName || '錄音室';
  var rate = ((settings.payment || {}).hourlyRate) || 0;
  var membersCache = null; // 會員預約單上不帶 Email（隱私），寄信時才從會員資料查
  function emailFor_(b) {
    if (b.email) return b.email;
    if (!b.memberCode) return '';
    if (!membersCache) membersCache = fbGet('members') || {};
    return (membersCache[b.memberCode] || {}).email || '';
  }
  var tStr = fmtD_(new Date());
  for (var id in bookings) {
    var b = bookings[id];
    // 過去的事件一律不寄通知，只標記為已通知（避免歷史紀錄被補寄）
    if (b.date < tStr) {
      if (!b.adminNotifiedAt && b.status === 'pending') upd['bookings/' + id + '/adminNotifiedAt'] = Date.now();
      if (!b.userNotifiedAt && (b.status === 'confirmed' || b.status === 'rejected')) upd['bookings/' + id + '/userNotifiedAt'] = Date.now();
      if (!b.cancelNotifiedAt && b.status === 'cancelled') upd['bookings/' + id + '/cancelNotifiedAt'] = Date.now();
      if (b.cancelReq && !b.cancelReq.notifiedAt) upd['bookings/' + id + '/cancelReq/notifiedAt'] = Date.now();
      if (b.cancelDenied && !b.cancelDenied.notifiedAt) upd['bookings/' + id + '/cancelDenied/notifiedAt'] = Date.now();
      continue;
    }
    var when = b.date + '（' + '日一二三四五六'.charAt(new Date(b.date + 'T00:00:00').getDay()) + '）' + fmtT_(b.s) + '–' + fmtT_(b.e);
    var payTxt = b.payMethod === 'transfer' ? ('匯款 NT$' + (b.amount || 0) + (b.invTaxId ? '（含 5% 稅）' : '') + '・末五碼 ' + (b.payLast5 || '—')) : '使用會員時數';
    var showTxt = '節目：' + (b.show || '—') + '\n';
    var invTxt = b.invTaxId ? ('發票：' + (b.invTitle || '') + '　統編 ' + b.invTaxId + '\n') : '';
    // 4-0. 客人對已確認預約送出「取消申請」→ 通知管理員（後台「待審核」同意或駁回）
    if (b.status === 'confirmed' && b.cancelReq && !b.cancelReq.notifiedAt) {
      GmailApp.sendEmail(adminMail, '【' + room + '】取消申請待處理：' + when,
        '預約時段：' + when + '\n' +
        '預約人：' + (b.name || '') + '（' + (b.kind === 'm' ? '會員 ' + (b.memberCode || '') : '訪客') + '）\n' +
        '電話：' + (b.phone || '') + '\n' + showTxt + '付款：' + payTxt + (b.payRecv ? '（已收款，取消需退款）' : '') + '\n' +
        '取消原因：' + (b.cancelReq.reason || '—') + '\n\n' +
        '請至後台「待審核 → 取消申請」同意或駁回。', { name: room });
      upd['bookings/' + id + '/cancelReq/notifiedAt'] = Date.now();
    }
    // 4-0b. 取消申請被駁回 → 通知預約人（預約維持）
    if (b.cancelDenied && !b.cancelDenied.notifiedAt) {
      var dmail = emailFor_(b);
      if (dmail) {
        GmailApp.sendEmail(dmail, '【' + room + '】取消申請未通過：' + when,
          (b.name || '') + ' 您好，\n\n您對以下預約提出的取消申請未能通過，預約維持有效：\n\n' +
          '　時段：' + when + '\n　付款：' + payTxt + '\n' +
          (b.cancelDenied.reason ? '　說明：' + b.cancelDenied.reason + '\n' : '') +
          '\n如有疑問請直接與我們聯繫。\n\n' + room + ' 敬上', { name: room });
      }
      upd['bookings/' + id + '/cancelDenied/notifiedAt'] = Date.now();
    }
    // 4a. 新申請（待審核的匯款單）→ 通知管理員
    if (b.status === 'pending' && b.payMethod === 'transfer' && !b.adminNotifiedAt) {
      GmailApp.sendEmail(adminMail, '【' + room + '】新預約申請待審核：' + when,
        '預約時段：' + when + '\n' +
        '申請人：' + (b.name || '') + '（' + (b.kind === 'm' ? '會員 ' + (b.memberCode || '') : '訪客') + '）\n' +
        '電話：' + (b.phone || '') + '\nEmail：' + (b.email || '—') + '\n' + showTxt +
        '付款：' + payTxt + '\n' + invTxt + '備註：' + (b.note || '—') + '\n\n' +
        '請至後台核對款項後核准。', { name: room });
      upd['bookings/' + id + '/adminNotifiedAt'] = Date.now();
    }
    // 4a-2. 會員匯款單（已自動成立）→ 通知管理端核對收款（後台「預約總覽」勾「已收款」）
    if (b.status === 'confirmed' && b.kind === 'm' && b.payMethod === 'transfer' && !b.adminNotifiedAt) {
      GmailApp.sendEmail(adminMail, '【' + room + '】會員匯款預約已成立，請核對收款：' + when,
        '預約時段：' + when + '\n' +
        '會員：' + (b.name || '') + '（' + (b.memberCode || '') + '）\n' + showTxt +
        '應收：' + payTxt + '\n' + invTxt + '備註：' + (b.note || '—') + '\n\n' +
        '預約已自動成立；收到款項後請至後台「預約總覽」勾選「已收款」。', { name: room });
      upd['bookings/' + id + '/adminNotifiedAt'] = Date.now();
    }
    // 4b. 確認 / 婉拒 → 通知預約人（訪客用表單 Email；會員自動查會員資料的 Email）
    if ((b.status === 'confirmed' || b.status === 'rejected') && !b.userNotifiedAt) {
      var mail = emailFor_(b);
      if (!mail) continue;
      if (b.status === 'confirmed') {
        GmailApp.sendEmail(mail, '【' + room + '】預約已確認：' + when,
          (b.name || '') + ' 您好，\n\n您的預約已確認：\n\n' +
          '　時段：' + when + '\n　' + showTxt + '　付款：' + payTxt + '\n' + (invTxt ? '　' + invTxt : '') + '\n' +
          (settings.notice ? settings.notice + '\n\n' : '') + room + ' 敬上', { name: room });
      } else {
        GmailApp.sendEmail(mail, '【' + room + '】預約未能成立：' + when,
          (b.name || '') + ' 您好，\n\n很抱歉，您的預約未能成立：\n\n' +
          '　時段：' + when + '\n　原因：' + (b.rejectReason || '時段無法安排') + '\n\n' +
          '如有匯款，我們將與您聯繫退款事宜。\n\n' + room + ' 敬上', { name: room });
      }
      upd['bookings/' + id + '/userNotifiedAt'] = Date.now();
    }
    // 4c. 取消（預約人自行取消 / 後台取消 / 日曆端刪除）→ 通知管理端與預約人
    if (b.status === 'cancelled' && !b.cancelNotifiedAt) {
      var who = (b.name || '') + (b.kind === 'm' ? '（會員 ' + (b.memberCode || '') + '）' : '（訪客）') + (b.cancelReq ? (b.autoCancelled ? '・依預約人取消申請（符合期限，系統自動通過）' : '・依預約人取消申請') : '');
      GmailApp.sendEmail(CANCEL_NOTIFY, '【' + room + '】預約已取消：' + when,
        '以下預約已取消：\n\n　時段：' + when + '\n　預約人：' + who +
        '\n　電話：' + (b.phone || '—') + '\n　付款：' + payTxt +
        (b.payMethod === 'transfer' ? '\n\n※ 此單為匯款付款，請確認是否需退款。' : ''), { name: room });
      var cmail = emailFor_(b);
      if (cmail && cmail !== CANCEL_NOTIFY) {
        GmailApp.sendEmail(cmail, '【' + room + '】您的預約已取消：' + when,
          (b.name || '') + ' 您好，\n\n您的預約已取消：\n\n　時段：' + when + '\n　付款：' + payTxt + '\n\n' +
          (b.payMethod === 'transfer' ? '如已完成匯款，我們將與您聯繫退款事宜。\n\n' : '') +
          '歡迎再次預約：' + SITE_URL + '\n\n' + room + ' 敬上', { name: room });
      }
      upd['bookings/' + id + '/cancelNotifiedAt'] = Date.now();
    }
  }
}

// ── 輔助：手動安裝觸發器（執行一次即可） ──
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncTick') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncTick').timeBased().everyMinutes(1).create();
}
// ── 輔助：測試連線（執行後看記錄） ──
function testConnection() {
  var s = fbGet('settings');
  Logger.log('settings: ' + JSON.stringify(s).slice(0, 300));
  var calId = ((s && s.calendar) || {}).calendarId;
  var cal = calId ? CalendarApp.getCalendarById(calId) : null;
  Logger.log('calendar: ' + (cal ? cal.getName() : '找不到（請確認權限與 ID）'));
}

// ═════════════════════════════════════════════════════════════
// 場地月報表寄信入口（網頁應用程式 doPost）
// ─────────────────────────────────────────────────────────────
// 用途：本機的報表腳本在使用者確認後呼叫，用「專案擁有者」
//       （walkinstudiotw@gmail.com）的身分把當月報表寄給場地方，附 xlsx。
// 保護：① REPORT_SECRET 密鑰 ② 收件人必須在 REPORT_RECIPIENTS 白名單內
//       ③ 每日寄送上限 ④ 同一份報表 6 小時內不重複寄（除非帶 force）
// 設定（專案設定 → 指令碼屬性）：
//   REPORT_SECRET     = 一組至少 24 字元的隨機字串（與本機設定檔相同）
//   REPORT_RECIPIENTS = 允許的收件人與副本信箱，逗號分隔
// 部署：部署 → 新增部署作業 → 類型「網頁應用程式」
//       執行身分＝我；存取權＝任何人。把產生的 /exec 網址交給本機設定。
//       之後若再改這一段程式，要「管理部署作業 → 編輯 → 版本：新版本」才會生效。
// ═════════════════════════════════════════════════════════════
var REPORT_DAILY_LIMIT = 5;

function doPost(e) {
  var out;
  try {
    out = handleReportPost_(JSON.parse((e && e.postData && e.postData.contents) || '{}'));
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function safeEqual_(a, b) { // 長度固定的逐字比較，避免從回應時間猜出密鑰
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function emailList_(v) {
  var arr = Array.isArray(v) ? v : String(v || '').split(',');
  return arr.map(function (s) { return String(s).trim().toLowerCase(); }).filter(function (s) { return s; });
}
function reportSentToday_(p) { // 屬性 REPORT_SENT_COUNT 存「YYYY-MM-DD:次數」
  var m = String(p.getProperty('REPORT_SENT_COUNT') || '').split(':');
  return m[0] === fmtD_(new Date()) ? (+m[1] || 0) : 0;
}

function reportSender_() {
  // 寄件帳號＝專案擁有者。刻意不用「取得目前使用者信箱」的 API：那會新增一個授權範圍，
  // 既有的每分鐘觸發器可能在重新授權前失效。主日曆的 ID 就是帳號信箱，且日曆權限本來就有。
  try { return String(CalendarApp.getDefaultCalendar().getId() || '').toLowerCase(); } catch (e) { return ''; }
}

function handleReportPost_(req) {
  var p = props_();
  var secret = p.getProperty('REPORT_SECRET') || '';
  if (secret.length < 24) throw new Error('REPORT_SECRET 未設定（至少 24 字元）');
  if (!safeEqual_(String(req.secret || ''), secret)) throw new Error('unauthorized');
  var sender = reportSender_();
  var allowed = emailList_(p.getProperty('REPORT_RECIPIENTS'));
  var sentToday = reportSentToday_(p);

  if (req.action === 'ping') { // 只檢查設定，不寄信
    return { ok: true, sender: sender, allowedRecipients: allowed, sentToday: sentToday, dailyLimit: REPORT_DAILY_LIMIT };
  }
  if (req.action !== 'sendVenueReport') throw new Error('unknown action');

  var to = emailList_(req.to), cc = emailList_(req.cc);
  if (!to.length) throw new Error('缺少收件人');
  to.concat(cc).forEach(function (a) {
    if (allowed.indexOf(a) < 0) throw new Error('收件人不在白名單（REPORT_RECIPIENTS）：' + a);
  });
  var subject = String(req.subject || '').trim(), body = String(req.body || '');
  if (!subject || subject.length > 200) throw new Error('主旨空白或過長');
  if (!body.trim() || body.length > 10000) throw new Error('內文空白或過長');
  var filename = String(req.filename || '');
  if (!/\.xlsx$/i.test(filename) || filename.length > 120) throw new Error('附件檔名必須是 .xlsx');
  var b64 = String(req.fileBase64 || '');
  if (!b64 || b64.length > 4000000) throw new Error('附件空白或過大');
  if (sentToday >= REPORT_DAILY_LIMIT) throw new Error('已達每日寄送上限（' + REPORT_DAILY_LIMIT + '）');

  // 同一份報表 6 小時內只寄一次（網路逾時重試時不會重複寄出）；確實要重寄時帶 force:true
  var key = String(req.idempotencyKey || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
  var cache = CacheService.getScriptCache();
  if (key && !req.force && cache.get('report_sent_' + key)) {
    return { ok: true, duplicate: true, sender: sender, message: '這份報表在 6 小時內已寄出過，未重複寄送' };
  }

  var blob = Utilities.newBlob(Utilities.base64Decode(b64),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename);
  var opt = { attachments: [blob], name: 'WalkIn Studio' };
  if (cc.length) opt.cc = cc.join(',');
  GmailApp.sendEmail(to.join(','), subject, body, opt);

  p.setProperty('REPORT_SENT_COUNT', fmtD_(new Date()) + ':' + (sentToday + 1));
  if (key) cache.put('report_sent_' + key, '1', 21600); // 6 小時（CacheService 的上限）
  return { ok: true, sender: sender, to: to, cc: cc, subject: subject, attachment: filename,
           attachmentBytes: blob.getBytes().length, sentAt: new Date().toISOString() };
}
