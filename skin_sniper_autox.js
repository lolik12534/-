/**
 * Skin Sniper for Standoff 2 — прототип 0.2 под AutoX.js (Android)
 *
 * Сценарий по реальным скриншотам рынка Standoff 2:
 *   Рынок (сетка 4x3, сортировка «Цене») → карточка предмета →
 *   «Запросов на покупку N шт. от X G» (лучший запрос) и предложения «КУПИТЬ» →
 *   покупка → «ПРОДАТЬ» → «ЗАПРОС НА ПРОДАЖУ»: поле цены + «СОЗДАТЬ».
 *
 * Правила:
 *   - комиссия 20%: выручка = цена_продажи * 0.8;
 *   - 0.03 → 0.04 отклоняется (маржа 6.7% < порога 15%);
 *   - баланс читается с экрана (G 0.59 вверху справа), без денег не покупаем;
 *   - экран не гаснет (device.keepScreenOn);
 *   - при обрыве связи жмём «Повторить/Переподключиться/Войти»;
 *   - 4 самопроверки при запуске.
 *
 * РЕЖИМЫ: CFG.mode = "scan" (только лог OCR) | "trade" (торговый сценарий).
 * CFG.dryRun = true — навигация по экранам разрешена (открыть карточку, назад),
 *                но «КУПИТЬ»/«СОЗДАТЬ» не нажимаются — сначала смотрим лог.
 *
 * ВНИМАНИЕ: автоматизация игрока нарушает правила Standoff 2 (Axlebolt):
 * рынок могут заблокировать, аккаунт — тоже. Риск на вас.
 */

var CFG = {
  packageName: "com.axlebolt.standoff2",
  mode: "trade",
  dryRun: true,
  tradeEnabled: true,
  commission: 0.20,
  minMarginPct: 15,
  minProfitGold: 0.001,
  maxBuyGold: 0.05,          // дороже не покупаем (просадки 0.03–0.05)
  reserveGold: 0.0,          // неснижаемый остаток баланса
  buyOrder: {                // «ЗАПРОС НА ПОКУПКУ» (кнопка ЗАКАЗАТЬ на карточке)
    enabled: true,
    price: 0.03,             // цену запроса ставим 0.03 (просадка)
    qty: 1
  },
  scanIntervalMs: 1500,
  keepScreen: true,
  dumpLines: true,
  cooldownMs: 90000,         // не открывать один и тот же предмет чаще
  netProblemWords: ["соединен", "подключен", "переподключ", "нет сети", "ошибка сети", "потеряно", "reconnect", "connection", "timeout", "таймаут"],
  retryButtonWords: ["повторить", "переподключ", "попробовать", "восстановить", "продолжить", "retry", "reconnect", "обновить", "войти"],
  confirmWords: ["подтверд", "купить", "создать", "заказать", "да", "ок", "ok"],  sellDialogWords: ["запрос на продажу", "введите цену", "вы получите"],
  grid: { minX: 0.27, minY: 0.12 },   // зона карточек (левая панель сортировки — до 0.27W)
  coords: {
    back: [0.057, 0.09],             // стрелка «<» в шапке
    sellPriceField: [0.67, 0.28],    // поле цены в «ЗАПРОС НА ПРОДАЖУ»
    buyPriceField: [0.481, 0.403],   // поле «Введите цену» в «ЗАПРОС НА ПОКУПКУ»
    buyQtyField: [0.481, 0.512],     // поле «Введите количество»
    buyOrderBtn: [0.500, 0.696],     // кнопка «ЗАКАЗАТЬ» в диалоге
    dialogClose: [0.752, 0.255]      // крестик закрытия диалога
  }
};

var STATE = {
  running: true, errors: 0, ticks: 0,
  stage: "idle",            // idle | opened_item | buying | selling_dialog | selling_filled | listed
  candidate: null,          // {ask, posKey}
  pending: null,            // {title, ask, resale, kind}
  orderPhase: 0,            // фазы диалога «ЗАПРОС НА ПОКУПКУ»: 1 цена → 2 кол-во → 3 ЗАКАЗАТЬ
  cooldown: {},             // ключ → timestamp
  lastMarketLog: 0,
  lastUnknown: ""
};

var store = null;
try { store = storages.create("skinsniper.standoff2.state"); } catch (e) { store = null; }
var LOG_PATH = null;
try {
  var dir = files.join(files.getSdcardPath(), "SkinSniper");
  files.ensureDir(files.join(dir, "log.txt"));
  LOG_PATH = files.join(dir, "log.txt");
} catch (e) { LOG_PATH = null; }

// ── Логирование ──────────────────────────────────────────────────────────────
function logLine(msg) {
  var t = new Date().toTimeString().slice(0, 8);
  var line = "[" + t + "] " + msg;
  log(line);
  try {
    if (LOG_PATH) files.append(LOG_PATH, line + "\n");
    else if (store) {
      var arr = store.get("lines", []);
      arr.push(line);
      if (arr.length > 400) arr = arr.slice(arr.length - 400);
      store.put("lines", arr);
    }
  } catch (e) {}
}

// ── Математика комиссии (чистые функции) ────────────────────────────────────
function toNum(v) {
  if (v === null || v === undefined) return NaN;
  var n = parseFloat(String(v).replace(",", ".").replace(/\s+/g, ""));
  return isFinite(n) ? n : NaN;
}
function netProceeds(sellGold) { return sellGold * (1 - CFG.commission); }
function marginPct(buyGold, sellGold) {
  if (!(buyGold > 0) || !(sellGold > 0)) return -1e9;
  return ((netProceeds(sellGold) - buyGold) / buyGold) * 100;
}
function tradeOk(buyGold, sellGold) {
  if (!(buyGold > 0) || !(sellGold > 0)) return false;
  var profit = netProceeds(sellGold) - buyGold;
  return profit > 0 && marginPct(buyGold, sellGold) >= CFG.minMarginPct && profit >= CFG.minProfitGold;
}
function fmt(v) { return isNaN(v) ? "—" : (Math.round(v * 100) / 100).toFixed(2) + " G"; }
function price2(v) { return (Math.round(v * 100) / 100).toFixed(2); }

// Строка считается ценой: «G 0.05», «0.05 G», «0,03», «0.05»; имя «AKR-12» — не цена.
function parsePriceText(text) {
  var s = String(text === null || text === undefined ? "" : text).trim().replace(/\s+/g, "").replace(",", ".");
  var m = s.match(/^(?:G)?(\d{1,6}(?:\.\d{1,4})?)(?:G|голд[аы]?|gold)?$/i);
  if (!m) return NaN;
  return toNum(m[1]);
}

// ── 4 самопроверки при запуске ───────────────────────────────────────────────
function selfTest(captureOk) {
  var res = [];
  function t(name, cond, detail) { res.push((cond ? "OK   " : "FAIL ") + name + (detail ? " — " + detail : "")); }
  var feeOk = !tradeOk(0.03, 0.04) && Math.abs(marginPct(0.03, 0.04) - 6.6667) < 0.01
    && tradeOk(0.03, 0.05) && Math.abs(marginPct(0.03, 0.05) - 33.3333) < 0.02;
  t("комиссия 20%: 0.03→0.04 отклоняется (6.7%), 0.03→0.05 проходит (33.3%)", feeOk, marginPct(0.03, 0.04).toFixed(2) + "% / " + marginPct(0.03, 0.05).toFixed(2) + "%");
  t("парсер цен: «G 0.05»→0.05, «0,03»→0.03, «AKR-12» — не цена", parsePriceText("G 0.05") === 0.05 && parsePriceText("0,03") === 0.03 && isNaN(parsePriceText("AKR-12")));
  t("OCR paddle доступен", typeof paddle !== "undefined" && typeof paddle.ocr === "function");
  t("разрешение на захват экрана получено", captureOk === true);
  return res;
}

// ── Экран и OCR ──────────────────────────────────────────────────────────────
function recognizeScreen() {
  var img = captureScreen();
  var raw;
  try { raw = paddle.ocr(img) || []; }
  catch (e) { logLine("OCR недоступен: " + e + ". Нужен AutoX.js 6.x со встроенным paddle OCR"); return null; }
  var lines = [];
  for (var i = 0; i < raw.length; i++) {
    var r = raw[i];
    if (!r || !r.text) continue;
    var b = r.bounds || { left: 0, top: 0, right: 0, bottom: 0 };
    lines.push({
      text: String(r.text).trim(),
      x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2,
      left: b.left, top: b.top, right: b.right, bottom: b.bottom,
      conf: r.confidence || 0
    });
  }
  lines.sort(function (a, b) { return a.top - b.top || a.left - b.left; });
  return lines;
}

function dumpLines(tick, lines) {
  var parts = [];
  var n = Math.min(lines.length, 40);
  for (var i = 0; i < n; i++) parts.push('"' + lines[i].text + '"@' + Math.round(lines[i].x) + ',' + Math.round(lines[i].y));
  logLine("SCREEN#" + tick + " [" + lines.length + "]: " + parts.join(" | "));
}

function lower(s) { return String(s).toLowerCase(); }
function linesText(lines) { var a = []; for (var i = 0; i < lines.length; i++) a.push(lower(lines[i].text)); return a.join(" | "); }
function isPriceLine(l) { return isFinite(parsePriceText(l.text)); }

function findTextLine(lines, sub) {
  var s = lower(sub);
  for (var i = 0; i < lines.length; i++) if (lower(lines[i].text).indexOf(s) >= 0) return lines[i];
  return null;
}

function priceLineNear(lines, y, xMin, xMax) {
  // числовая строка на той же высоте (строка-цена в карточке/таблице)
  var best = null, bestD = 1e9;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (!isPriceLine(l)) continue;
    if (l.x < xMin || l.x > xMax) continue;
    var d = Math.abs(l.y - y);
    if (d < bestD) { bestD = d; best = l; }
  }
  if (best && bestD <= 0.05 * device.height) return best;
  return null;
}

// Баланс: верхняя правая зона «G 0.59 +»
function parseBalance(lines) {
  var W = device.width, H = device.height;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (l.y > 0.13 * H || l.x < 0.70 * W) continue;
    var m = l.text.match(/(\d+[.,]\d+)/);
    if (m) return toNum(m[1]);
  }
  return NaN;
}

// ── Разбор экранов рынка ────────────────────────────────────────────────────
var lastMarketIdleLog = 0;

function collectListPrices(lines) {
  var W = device.width, H = device.height;
  var arr = [];
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (l.x < CFG.grid.minX * W || l.y < CFG.grid.minY * H) continue;
    if (l.y < 0.13 * H && l.x > 0.7 * W) continue; // это баланс, не карточка
    var v = parsePriceText(l.text);
    if (isFinite(v) && v > 0) arr.push({ v: v, line: l });
  }
  arr.sort(function (a, b) { return a.line.y - b.line.y || a.line.x - b.line.x; });
  return arr;
}

function collectBuyRows(lines) {
  // строки предложений: [цена] ... [КУПИТЬ]
  var rows = [];
  for (var i = 0; i < lines.length; i++) {
    var t = lower(lines[i].text);
    if (t === "купить" || t === "купить ") {
      var p = priceLineNear(lines, lines[i].y, 0.45 * device.width, lines[i].x);
      if (p) rows.push({ price: parsePriceText(p.text), btn: lines[i], y: lines[i].y });
    }
  }
  rows.sort(function (a, b) { return a.y - b.y; });
  return rows;
}

function collectSoldPrices(lines) {
  // строки истории: [цена] ... [ПРОДАНО]
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    if (lower(lines[i].text).indexOf("продано") < 0) continue;
    var p = priceLineNear(lines, lines[i].y, 0.45 * device.width, lines[i].x);
    if (p) out.push(parsePriceText(p.text));
  }
  return out;
}

function parseBid(lines) {
  // «Запросов на покупку 2992 шт. от» + рядом справа «0.05 G»
  for (var i = 0; i < lines.length; i++) {
    if (lower(lines[i].text).indexOf("запросов на покупку") < 0) continue;
    var m = lines[i].text.match(/от\s*(\d+[.,]\d+)/);
    if (m) return toNum(m[1]);
    var p = priceLineNear(lines, lines[i].y, 0.55 * device.width, device.width);
    if (p) return parsePriceText(p.text);
    // цена может быть на следующей строке справа
    var best = null, bestDy = 0.09 * device.height;
    for (var j = 0; j < lines.length; j++) {
      var l = lines[j];
      if (!isPriceLine(l) || l.x < 0.55 * device.width) continue;
      var dy = l.y - lines[i].y;
      if (dy >= 0 && dy < bestDy) { bestDy = dy; best = l; }
    }
    if (best) return parsePriceText(best.text);
  }
  return NaN;
}

// ── Обрыв связи ─────────────────────────────────────────────────────────────
function findWordLine(lines, words, skip) {
  for (var i = 0; i < lines.length; i++) {
    if (lines[i] === skip) continue;
    var t = lower(lines[i].text);
    for (var w = 0; w < words.length; w++) if (t.indexOf(words[w]) >= 0) return lines[i];
  }
  return null;
}

function handleDisconnect(lines) {
  var problem = findWordLine(lines, CFG.netProblemWords, null);
  if (!problem) return false;
  var btn = findWordLine(lines, CFG.retryButtonWords, problem);
  logLine("Обрыв связи: «" + problem.text + "»" + (btn ? " → кнопка «" + btn.text + "»" : " — кнопка не найдена, ждём"));
  if (btn && !CFG.dryRun && CFG.mode === "trade") { click(btn.x, btn.y); sleep(1200); }
  return true;
}

// ── Навигация и торговый сценарий ───────────────────────────────────────────
function tapFraction(fx, fy, why) {
  var x = Math.round(device.width * fx), y = Math.round(device.height * fy);
  logLine("TAP " + (why || "") + " @" + fx.toFixed(3) + "," + fy.toFixed(3));
  click(x, y);
  sleep(900);
}

function backToMarket(lines) {
  // если есть диалог — закрыть крестиком, иначе стрелка «<»
  var all = linesText(lines);
  if (all.indexOf("запрос на продажу") >= 0 || all.indexOf("запрос на покупку") >= 0) {
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  var back = findTextLine(lines, "<");
  if (back) { click(back.x, back.y); sleep(900); }
  else tapFraction(CFG.coords.back[0], CFG.coords.back[1], "назад");
}

function detectPage(lines) {
  var all = linesText(lines);
  if (all.indexOf("запрос на продажу") >= 0) return "sellDialog";
  if (all.indexOf("запрос на покупку") >= 0) return "buyOrderDialog";
  if (all.indexOf("запросов на покупку") >= 0 || all.indexOf("предложений") >= 0) return "item";
  if (all.indexOf("сортировать по") >= 0 || (all.indexOf("фильтр") >= 0 && all.indexOf("рынок") >= 0)) return "market";
  if (all.indexOf("инвентарь") >= 0) return "inventory";
  return "unknown";
}

function posKey(line) { return "pos:" + Math.round(line.x / device.width * 20) + ":" + Math.round(line.y / device.height * 20); }
function titleKey(title) { return "title:" + title; }

function handleMarket(lines) {
  var prices = collectListPrices(lines);
  if (prices.length === 0) {
    if (Date.now() - lastMarketIdleLog > 10000) { lastMarketIdleLog = Date.now(); logLine("Рынок: цены не распознаны на экране"); }
    return;
  }
  // проверяем сортировку по возрастанию
  var asc = true;
  for (var k = 1; k < prices.length; k++) if (prices[k].v < prices[k - 1].v - 0.0001) asc = false;
  if (!asc) {
    var sortLine = findTextLine(lines, "цене");
    if (sortLine) {
      logLine("Рынок: список не по возрастанию — нажимаю «Цене»");
      click(sortLine.x, sortLine.y);
      sleep(900);
      return;
    }
  }
  var now = Date.now();
  var tried = 0;
  for (var p = 0; p < prices.length; p++) {
    var pr = prices[p];
    if (pr.v > CFG.maxBuyGold) continue;
    tried++;
    var key = posKey(pr.line);
    if ((STATE.cooldown[key] || 0) > now) continue;
    STATE.cooldown[key] = now + CFG.cooldownMs;
    STATE.candidate = { ask: pr.v, posKey: key };
    STATE.stage = "opened_item";
    logLine("Рынок: открываю карточку по цене " + fmt(pr.v) + " (x=" + Math.round(pr.line.x) + ", y=" + Math.round(pr.line.y) + ")");
    click(pr.line.x, pr.line.y);
    sleep(1100);
    return;
  }
  if (Date.now() - lastMarketIdleLog > 15000) {
    lastMarketIdleLog = Date.now();
    logLine("Рынок: подходящих лотов (≤ " + fmt(CFG.maxBuyGold) + ") нет среди " + prices.length + " цен (дешёвых " + tried + ")");
  }
}

function handleItem(lines) {
  var W = device.width, H = device.height, now = Date.now();
  var title = "";
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (l.y < 0.13 * H && l.x > 0.08 * W && l.x < 0.6 * W && l.text.length > 2) { title = l.text; break; }
  }
  var bid = parseBid(lines);
  var buys = collectBuyRows(lines);
  var sold = collectSoldPrices(lines);
  var ask = buys.length ? buys[0].price : (STATE.candidate ? STATE.candidate.ask : NaN);
  var resale = !isNaN(bid) ? bid : NaN;
  for (var s = 0; s < sold.length; s++) if (isNaN(resale) || sold[s] > resale) resale = sold[s];
  var balance = parseBalance(lines);
  var tkey = titleKey(title);

  if (STATE.stage === "opened_item") {
    logLine("Карточка «" + title + "»: цена=" + fmt(ask) + ", лучший запрос=" + fmt(bid) + ", продано=" + (sold.length ? sold.join("/") : "—") + ", предложений с КУПИТЬ=" + buys.length + ", баланс=" + fmt(balance));

    if (isNaN(balance)) { logLine("  → не распознал баланс — не рискую, назад"); STATE.stage = "idle"; backToMarket(lines); return; }

    // 1) Прямая покупка лота с кнопкой «КУПИТЬ» (строка там же, где «ПРОДАНО»)
    if (buys.length > 0 && !isNaN(ask) && tradeOk(ask, resale)) {
      if (balance < ask + CFG.reserveGold) {
        logLine("  → НЕ ПОКУПАЮ «" + title + "»: не хватает голды (баланс " + fmt(balance) + " < " + fmt(ask + CFG.reserveGold) + ")");
        STATE.stage = "idle"; backToMarket(lines); return;
      }
      logLine("  → ВЫГОДНО «" + title + "»: купить " + fmt(ask) + " → продать " + fmt(resale) + " → чистыми " + fmt(netProceeds(resale)) + ", профит " + fmt(netProceeds(resale) - ask) + " (" + marginPct(ask, resale).toFixed(1) + "%)");
      if (CFG.dryRun || !CFG.tradeEnabled) {
        logLine("  → DRY-RUN: покупку не нажимаю (dryRun=false включит реальные нажатия)");
        STATE.stage = "idle"; backToMarket(lines); return;
      }
      STATE.pending = { title: title, ask: ask, resale: resale, kind: "buy" };
      STATE.stage = "buying";
      logLine("  → ПОКУПАЮ: нажимаю «КУПИТЬ» у предложения " + fmt(buys[0].price));
      click(buys[0].btn.x, buys[0].btn.y);
      sleep(1500);
      return;
    }

    // 2) Не выгодно сразу / нет кнопки «КУПИТЬ» → пробуем «ЗАПРОС НА ПОКУПКУ» по CFG.buyOrder.price (0.03)
    if (!isNaN(ask)) logLine("  → прямая покупка невыгодна: " + fmt(ask) + " → " + fmt(resale) + " = маржа " + marginPct(ask, resale).toFixed(1) + "% < " + CFG.minMarginPct + "%");
    var P = CFG.buyOrder.price;
    if (CFG.buyOrder.enabled && !isNaN(resale) && tradeOk(P, resale)) {
      if (balance < P * CFG.buyOrder.qty + CFG.reserveGold) {
        logLine("  → НЕ СТАВЛЮ ЗАПРОС «" + title + "»: не хватает голды (баланс " + fmt(balance) + " < " + fmt(P * CFG.buyOrder.qty) + ")");
        STATE.stage = "idle"; backToMarket(lines); return;
      }
      var orderBtn = findTextLine(lines, "заказать");
      if (orderBtn) {
        logLine("  → ЗАПРОС НА ПОКУПКУ «" + title + "» по " + fmt(P) + " ×" + CFG.buyOrder.qty + " → продажа " + fmt(resale) + " → чистыми " + fmt(netProceeds(resale)) + ", маржа " + marginPct(P, resale).toFixed(1) + "%");
        STATE.pending = { title: title, ask: P, resale: resale, kind: "order" };
        STATE.stage = "order_opening";
        STATE.orderPhase = 0;
        if (CFG.dryRun || !CFG.tradeEnabled) {
          logLine("  → DRY-RUN: «ЗАКАЗАТЬ» не нажимаю (dryRun=false включит реальные нажатия)");
          STATE.stage = "idle"; STATE.pending = null; backToMarket(lines); return;
        }
        click(orderBtn.x, orderBtn.y);
        sleep(1000);
        return;
      }
    } else if (CFG.buyOrder.enabled && !isNaN(resale)) {
      logLine("  → ОТКАЗ «" + title + "»: " + fmt(P) + " → " + fmt(resale) + " = маржа " + marginPct(P, resale).toFixed(1) + "% < " + CFG.minMarginPct + "% (после комиссии 20% чистыми " + fmt(netProceeds(resale)) + ")");
    }
    if (isNaN(ask) && isNaN(resale)) logLine("  → нет цен на карточке — пропуск");
    STATE.stage = "idle"; backToMarket(lines); return;
  }

  if (STATE.stage === "buying") {
    // Вернулись на карточку после покупки (диалог подтверждения мог быть обработан выше)
    logLine("После покупки: на карточке «" + title + "», баланс " + fmt(balance) + " — выставляю лот на продажу");
    var sellBtn = findTextLine(lines, "продать");
    if (sellBtn) {
      STATE.stage = "selling_dialog";
      click(sellBtn.x, sellBtn.y);
      sleep(1000);
    } else {
      logLine("  → кнопка «ПРОДАТЬ» не найдена — назад");
      STATE.stage = "idle"; backToMarket(lines);
    }
    return;
  }

  if (STATE.stage === "listed" || STATE.stage === "order_placed") {
    logLine(STATE.stage === "order_placed" ? "Запрос на покупку поставлен. Возвращаюсь на рынок." : "Лот выставлен. Возвращаюсь на рынок.");
    if (STATE.pending) STATE.cooldown[titleKey(STATE.pending.title)] = now + CFG.cooldownMs;
    STATE.stage = "idle"; STATE.pending = null; STATE.candidate = null;
    backToMarket(lines);
    return;
  }

  if (STATE.stage === "selling_filled") {
    // диалог почему-то закрыт — возвращаемся в исходное состояние
    STATE.stage = "idle"; STATE.pending = null; STATE.candidate = null;
    backToMarket(lines);
    return;
  }

  if (STATE.stage === "order_opening") {
    logLine("Диалог «ЗАПРОС НА ПОКУПКУ» не открылся — сбрасываю состояние");
    STATE.stage = "idle"; STATE.pending = null; STATE.orderPhase = 0;
    backToMarket(lines);
  }
}

function findPriceField(lines) {
  // «Введите цену» → поле справа / ниже
  for (var i = 0; i < lines.length; i++) {
    if (lower(lines[i].text).indexOf("введите цену") < 0) continue;
    return { x: Math.round(device.width * 0.67), y: Math.round(lines[i].y + 0.01 * device.height) };
  }
  return null;
}

function typePrice(value) {
  var s = price2(value);
  var ok = false;
  try {
    var ed = className("android.widget.EditText").findOne(1200);
    if (ed) { ed.setText(s); ok = true; logLine("Поле цены: EditText.setText(" + s + ")"); }
  } catch (e) { logLine("EditText: " + e); }
  if (!ok) {
    try { input(s); ok = true; logLine("Поле цены: input(" + s + ")"); }
    catch (e2) { logLine("input() не сработал: " + e2); }
  }
  sleep(600);
  return ok;
}

function handleSellDialog(lines) {
  if (!STATE.pending) {
    logLine("Диалог продажи без активной сделки — закрываю");
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  var S = STATE.pending.resale;
  if (STATE.stage === "selling_dialog") {
    var fld = findPriceField(lines);
    var fx = fld ? fld.x : CFG.coords.sellPriceField[0] * device.width;
    var fy = fld ? fld.y : CFG.coords.sellPriceField[1] * device.height;
    logLine("Диалог «ЗАПРОС НА ПРОДАЖУ»: ввожу цену " + fmt(S) + " в поле (" + Math.round(fx) + "," + Math.round(fy) + ")");
    click(fx, fy);
    sleep(800);
    typePrice(S);
    STATE.stage = "selling_filled";
    sleep(700);
    return;
  }
  if (STATE.stage === "selling_filled") {
    var net = price2(netProceeds(S));
    var all = linesText(lines);
    var priceSeen = all.indexOf(price2(S)) >= 0;
    var netSeen = all.indexOf(net) >= 0;
    var createBtn = findTextLine(lines, "создать");
    logLine("Диалог продажи: цена " + fmt(S) + (priceSeen ? " в поле видна" : " в поле НЕ видна") + ", «получите» " + net + (netSeen ? " совпало" : " не совпало") + (createBtn ? ", «СОЗДАТЬ» найдена" : ", «СОЗДАТЬ» не найдена"));
    if (createBtn && priceSeen && netSeen) {
      if (CFG.dryRun || !CFG.tradeEnabled) { logLine("  → DRY-RUN: «СОЗДАТЬ» не нажимаю"); STATE.stage = "idle"; STATE.pending = null; return; }
      click(createBtn.x, createBtn.y);
      sleep(1500);
      logLine("  → Лот выставлен: " + STATE.pending.title + " за " + fmt(S) + " (чистыми " + fmt(netProceeds(S)) + ")");
      STATE.stage = "listed";
      return;
    }
    logLine("  → не подтвердилось — закрываю диалог");
    STATE.stage = "opened_item";
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
  }
}

function typeValue(field, value, label) {
  var s = String(value);
  var ok = false;
  try {
    var ed = className("android.widget.EditText").findOne(800);
    if (ed) { ed.setText(s); ok = true; logLine("Поле «" + label + "»: EditText.setText(" + s + ")"); }
  } catch (e) { logLine("EditText «" + label + "»: " + e); }
  if (!ok) {
    try { input(s); ok = true; logLine("Поле «" + label + "»: input(" + s + ")"); }
    catch (e2) { logLine("input(«" + label + "») не сработал: " + e2); }
  }
  sleep(500);
  return ok;
}

function typePrice(value) { return typeValue(null, price2(value), "Введите цену"); }

// Диалог «ЗАПРОС НА ПОКУПКУ»: Введите цену / Введите количество / итог «0.04 G» / ЗАКАЗАТЬ
function handleBuyOrderDialog(lines) {
  if (!STATE.pending || STATE.stage !== "order_opening") {
    logLine("Диалог «ЗАПРОС НА ПОКУПКУ»: нет активного намерения — закрываю");
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  // защита от двойного срабатывания: если диалог остался открытым после заказа, а баланс уже изменился — просто закрываем
  STATE.orderTries = (STATE.orderTries || 0) + 1;
  if (STATE.orderTries > 12) {
    logLine("Диалог «ЗАПРОС НА ПОКУПКУ»: слишком много попыток — закрываю");
    STATE.orderTries = 0; STATE.orderPhase = 0; STATE.stage = "idle"; STATE.pending = null;
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  var P = CFG.buyOrder.price, Q = CFG.buyOrder.qty;
  if (!STATE.orderPhase) STATE.orderPhase = 1;
  if (STATE.orderPhase === 1) {
    // вводим цену
    tapFraction(CFG.coords.buyPriceField[0], CFG.coords.buyPriceField[1], "поле цены запроса");
    sleep(600);
    typeValue(null, price2(P), "Введите цену");
    STATE.orderPhase = 2;
    sleep(500);
    return;
  }
  if (STATE.orderPhase === 2) {
    tapFraction(CFG.coords.buyQtyField[0], CFG.coords.buyQtyField[1], "поле количества");
    sleep(600);
    typeValue(null, String(Q), "Введите количество");
    STATE.orderPhase = 3;
    sleep(500);
    return;
  }
  // фаза 3: сверяем поля и итог
  var sP = price2(P), sQ = String(Q);
  var total = P * Q;
  var all = linesText(lines);
  var priceSeen = all.indexOf(sP) >= 0;
  var qtySeen = all.indexOf(" " + sQ + " ") >= 0 || all.indexOf(", " + sQ + " ") >= 0 || all.indexOf("шт") >= 0;
  var totalSeen = all.indexOf(price2(total)) >= 0;
  var balance = parseBalance(lines);
  var canPay = isNaN(balance) ? false : balance >= total + CFG.reserveGold;
  // важна кнопка ВНУТРИ диалога (нижняя часть экрана), а не «ЗАКАЗАТЬ» на фоне карточки
  var btn = null;
  for (var bi = 0; bi < lines.length; bi++) {
    if (lower(lines[bi].text).indexOf("заказать") >= 0 && lines[bi].y > 0.5 * device.height) { btn = lines[bi]; break; }
  }
  if (!btn) {
    btn = { x: CFG.coords.buyOrderBtn[0] * device.width, y: CFG.coords.buyOrderBtn[1] * device.height };
    logLine("Кнопка «ЗАКАЗАТЬ» в диалоге не распознана — жму по координатам " + Math.round(btn.x) + "," + Math.round(btn.y));
  }
  logLine("Диалог запроса: цена " + fmt(P) + (priceSeen ? " видна" : " НЕ видна") + ", кол-во " + Q + (qtySeen ? " видно" : " НЕ видно") + ", итог " + fmt(total) + (totalSeen ? " совпал" : " НЕ совпал") + ", баланс " + fmt(balance) + (canPay ? " хватает" : " НЕ ХВАТАЕТ") + (btn ? ", «ЗАКАЗАТЬ» найдена" : ", «ЗАКАЗАТЬ» не найдена"));
  if (!priceSeen || !totalSeen || !btn || !canPay) {
    logLine("  → условия не выполнены — закрываю диалог без заказа");
    STATE.orderPhase = 0; STATE.stage = "idle"; STATE.pending = null;
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  if (CFG.dryRun || !CFG.tradeEnabled) {
    logLine("  → DRY-RUN: «ЗАКАЗАТЬ» не нажимаю");
    STATE.orderPhase = 0; STATE.stage = "idle"; STATE.pending = null;
    tapFraction(CFG.coords.dialogClose[0], CFG.coords.dialogClose[1], "закрыть диалог");
    return;
  }
  logLine("  → ЗАКАЗЫВАЮ: «ЗАКАЗАТЬ» на " + fmt(P) + " × " + Q + " = " + fmt(total));
  click(btn.x, btn.y);
  sleep(1600);
  STATE.orderPhase = 0;
  STATE.orderTries = 0;
  STATE.stage = "order_placed";
}

function handleConfirm(lines) {
  // диалог подтверждения (если игра его показывает): кнопка «Подтвердить/Купить/Да» в центре
  var W = device.width, H = device.height;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (l.y < 0.25 * H || l.y > 0.9 * H) continue;
    if (l.x < 0.3 * W || l.x > 0.7 * W) continue;
    var t = lower(l.text);
    for (var w = 0; w < CFG.confirmWords.length; w++) {
      if (t === CFG.confirmWords[w] || t.indexOf(CFG.confirmWords[w]) >= 0) {
        logLine("Диалог подтверждения: жму «" + l.text + "»");
        if (!CFG.dryRun && CFG.tradeEnabled) { click(l.x, l.y); sleep(1400); }
        else logLine("  → DRY-RUN: не нажимаю");
        return true;
      }
    }
  }
  return false;
}

function tradeStep(lines) {
  var page = detectPage(lines);
  if (page === "sellDialog") { handleSellDialog(lines); return; }
  if (page === "buyOrderDialog") { handleBuyOrderDialog(lines); return; }
  if (page === "item") { handleItem(lines); return; }
  if (page === "market") { handleMarket(lines); return; }
  if (page === "unknown") {
    if (STATE.stage === "buying" || STATE.stage === "selling_filled" || STATE.stage === "order_opening") {
      if (!handleConfirm(lines)) {
        var sig = linesText(lines).slice(0, 120);
        if (sig !== STATE.lastUnknown) { STATE.lastUnknown = sig; logLine("Неизвестный экран (" + STATE.stage + "): " + sig); }
      }
      return;
    }
    if (STATE.stage === "listed" || STATE.stage === "order_placed") { STATE.stage = "idle"; STATE.pending = null; STATE.orderPhase = 0; }
  }
}

// ── Главный цикл ─────────────────────────────────────────────────────────────
function loop() {
  while (STATE.running) {
    STATE.ticks++;
    try {
      if (CFG.keepScreen) device.keepScreenOn(3600 * 1000);
      if (!device.isScreenOn()) { device.wakeUpIfNeeded(); sleep(500); }
      if (currentPackage() !== CFG.packageName) { sleep(CFG.scanIntervalMs); continue; }
      var lines = recognizeScreen();
      if (lines === null) { sleep(3000); continue; }
      if (CFG.dumpLines && (STATE.ticks < 12 || STATE.ticks % 10 === 0)) dumpLines(STATE.ticks, lines);
      if (handleDisconnect(lines)) { sleep(CFG.scanIntervalMs); continue; }
      if (CFG.mode === "trade") tradeStep(lines);
    } catch (e) {
      STATE.errors++;
      logLine("Ошибка цикла #" + STATE.errors + ": " + e);
    }
    sleep(CFG.scanIntervalMs);
  }
}

function main() {
  logLine("=== Skin Sniper for Standoff 2 · прототип 0.2 ===");
  logLine("Режим: " + CFG.mode + (CFG.dryRun ? " (dry-run: покупка/продажа не нажимаются)" : " (БОЕВОЙ: реальные покупки!)") + ", комиссия " + Math.round(CFG.commission * 100) + "%, порог маржи " + CFG.minMarginPct + "%");
  var captureOk = false;
  try { captureOk = requestScreenCapture(); } catch (e) { logLine("requestScreenCapture: " + e); }
  if (!captureOk) toastLog("Нужно разрешение «Запись экрана» — запустите скрипт ещё раз и разрешите");
  var checks = selfTest(captureOk);
  var failed = 0;
  for (var i = 0; i < checks.length; i++) { logLine("SELFTEST " + checks[i]); if (checks[i].indexOf("FAIL") === 0) failed++; }
  toastLog("Самопроверка: " + (checks.length - failed) + "/" + checks.length + (captureOk ? "" : " (нет захвата экрана)"));
  if (CFG.keepScreen) { try { device.keepScreenOn(3600 * 1000); } catch (e) {} }
  if (captureOk) loop();
}

main();
