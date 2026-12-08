// Проверка клиентского состояния записи поездки — детерминированными сценариями, без
// браузера и без базы.
//
// Запуск: npm run check:client   (ничего не нужно, кроме node)
//
// ⚠️ Зачем отдельно от check-sampling. Проверка политики записи — про то, КАКИЕ точки
// пишутся. Эта — про то, что с ними происходит потом: как они лежат в очереди, как уходят
// на сервер и что происходит, когда человек закрывает поездку. Обе вещи решают одно —
// дойдёт ли записанная точка до базы, — но проверяются разными сценариями.
//
// ⚠️ Почему это не «тест компонента». Правило доставки и правило хранения лежат в
// `lib/track-client.ts` — модуле без React, без сети и без базы: хранилище и отправка
// приходят снаружи. Поэтому здесь подставляется хранилище, которое бросает, и отправка,
// которая отвечает не сразу, — и видно, что происходит с очередью и с порядком действий.

import {
  clearSession,
  createCloseLock,
  createQueueRunner,
  deliverThenClose,
  isPermanentFailure,
  loadQueue,
  loadSession,
  LS_QUEUE,
  LS_SESSION,
  saveQueue,
  saveSession,
  ServerRefusal,
} from "../lib/track-client.ts";
import { browserStore, sharedValue, storeGet, storeRemove, storeSet } from "../lib/browser-store.ts";
import { applyTheme, parseTheme, serializeTheme, THEME_KEY, themeBootScript, themeValue } from "../lib/theme.ts";
import { IDLE, answerStillHere, idleClear, idleReset, idleTick, newIdleState } from "../lib/track-idle.ts";
import { postJson } from "../lib/client-post.ts";
import { createPoller } from "../lib/client-poll.ts";
import { createSuggestRunner, SUGGEST_DEBOUNCE_MS } from "../lib/suggest-client.ts";
import { pressVote, readKarmaAnswer } from "../lib/karma-client.ts";
import { pointAccepted } from "../lib/track-limits.ts";
import {
  digitsOnly,
  isPhoneShaped,
  isRealPhone,
  MIN_DIGITS_CALLBACK,
  MIN_DIGITS_COMMENT,
  MIN_DIGITS_PUBLISH,
  phoneDigitCount,
  phoneDigits,
  telHref,
} from "../lib/phone-key.ts";
import { addressToSend } from "../lib/address-pick.ts";
// ⚠️ Номера карточки — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`): правило «есть ли такой номер у
// карточки» было написано в шести местах, и каждая копия отвечала по-своему.
import { cardPhoneKeys, cardPhoneOf, entryPhones, isPhoneOnCard } from "../lib/entry-phones.ts";
import { readJsonBody } from "../lib/request-input.ts";
import { errorText, readAnswerBody, refusalBody } from "../lib/answer.ts";
import { readMessages, readShare, readShares, readTripHandle, trackRefusal, TRIP_NOT_FOUND } from "../lib/track-answer.ts";
import { SHARE_NO_REASON, SHARE_REVOKED, shareRefusal, shareRefusalFor } from "../lib/share-answer.ts";
import { chatRefusal } from "../lib/chat-answer.ts";
// ⚠️ Причины отказа, которые повторялись в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): раньше слова и код каждой причины были написаны в семидесяти
// местах, и код ответа стоял вторым аргументом — его можно было забыть.
import {
  BAD_REQUEST,
  CABINET_UNAVAILABLE,
  CARD_NOT_FOUND,
  CARD_NOT_FOUND_IN_COMMENTS,
  CLAIM_NOT_FOUND,
  COMMENT_NOT_FOUND,
  COMMENTS_LIMITED,
  COMMENTS_UNAVAILABLE,
  EDIT_NOT_FOUND,
  LOGIN_REQUIRED,
  NEED_CARD_ID,
  NEED_COMMENT_ID,
  NEED_ENTRY_AND_INSTALL,
  NEED_ENTRY_ID,
  NOT_YOUR_CARD,
  NOT_YOUR_COMMENT,
  ORDER_LIMITED,
  RATE_LIMITED,
  RATINGS_UNAVAILABLE,
  STAFF_ONLY,
  UNKNOWN_ACTION,
  WORKER_NOT_FOUND,
} from "../lib/refusal-reasons.ts";

let failed = 0;
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => { console.error(`✗ ${m}`); failed++; };
const eq = (a, b, m) => (a === b ? ok(`${m}: ${a}`) : fail(`${m}: получено ${a}, ожидалось ${b}`));

/**
 * Ждать СОБЫТИЯ, а не фиксированное время.
 *
 * ⚠️ Почему. Сценарии проверяют ПОРЯДОК событий (какой запрос ушёл первым, какой ответ
 * применён), а порядок задаётся таймерами — и таймер в Node на Windows опаздывает: под
 * нагрузкой (сборка, антивирус, соседние гейты) `setTimeout(10)` отрабатывает за 30–50 мс.
 * Пока сценарий ждал отведённые миллисекунды и потом смотрел, ЧТО УСПЕЛО произойти, он
 * ПРОВАЛИВАЛСЯ на загруженной машине — не из-за ошибки в проверяемом коде.
 *
 * Наблюдалось на этой машине: «счётчик открытий: второй запрос — опрос, а не ещё одно
 * открытие: получено undefined» — второй запрос просто не успел уйти за отведённые 40 мс,
 * и «не успел» прочиталось как «опрос не помечен».
 *
 * Проверка, которая проваливается через раз, хуже отсутствующей — она притворяется
 * (уроки сессий, `docs/SESSION_HANDOFF.md`). Здесь ждём СОБЫТИЯ («второй запрос ушёл»,
 * «ответ применён»), а не часов: и на любой машине ожидание верное, и утверждение то же.
 *
 * `timeoutMs` — потолок ожидания: сценарий не должен висеть вечно, если событие не придёт.
 */
const until = async (pred, timeoutMs = 5000) => {
  const t0 = Date.now();
  for (;;) {
    if (pred()) return true;
    if (Date.now() - t0 >= timeoutMs) return pred();
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Точка-заглушка: правила доставки не смотрят на содержимое, только на количество. */
const point = (seq) => ({
  seq,
  point: { tMs: seq * 1000, latE7: 565120000, lngE7: 507030000, accDm: 80, spdCms: 1000, flags: 0, stopS: 0 },
});

/** Хранилище в памяти — как настоящее, но без браузера. */
function memStore() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    raw: map,
  };
}

/** Хранилище, которое бросает на каждом обращении — приватный режим, запрет хранилища. */
const brokenStore = {
  getItem() { throw new Error("SecurityError: доступ к хранилищу запрещён"); },
  setItem() { throw new Error("SecurityError: доступ к хранилищу запрещён"); },
  removeItem() { throw new Error("SecurityError: доступ к хранилищу запрещён"); },
};

// ── хранилище недоступно не роняет запись ────────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Доступ к `localStorage` бросает исключение в приватном
// режиме Firefox, при «блокировать данные сайтов» в Chrome и внутри некоторых встроенных
// браузеров (см. `lib/install-id.ts`). Раньше одно обращение к хранилищу — снятие сессии
// в `finish()` — было единственным незащищённым во всём репозитории, и бросок прерывал
// завершение поездки на полпути: поездка на сервере уже закрыта, а экран продолжал
// показывать «идёт запись».
{
  let threw = false;
  try {
    eq(storeGet(brokenStore, "k"), null, "чтение из недоступного хранилища — пусто, а не падение");
    eq(storeSet(brokenStore, "k", "v"), false, "запись в недоступное хранилище — «не записалось»");
    eq(storeRemove(brokenStore, "k"), false, "снятие из недоступного хранилища — «не снялось»");
    eq(loadSession(brokenStore), null, "сессия из недоступного хранилища — нет");
    eq(loadQueue(brokenStore).length, 0, "очередь из недоступного хранилища — пусто");
  } catch (e) {
    threw = true;
    fail(`недоступное хранилище должно переживаться, а не бросать: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!threw) ok("недоступное хранилище не роняет действие человека");
  // Хранилища нет вовсе (серверный рендер) — то же самое.
  eq(storeGet(null, "k"), null, "без хранилища чтение — пусто");
  eq(storeSet(null, "k", "v"), false, "без хранилища запись — «не записалось»");
  eq(storeRemove(null, "k"), false, "без хранилища снятие — «не снялось»");
  eq(browserStore(), null, "вне браузера хранилища нет");
}

// ── значение, разделяемое между вкладками ───────────────────────────────────────────────
//
// ⚠️ Что здесь. Правило «значение в хранилище, о котором знают все вкладки» было
// написано в трёх местах (`Favorites`, `ThemeSwitch`, `KarmaVote`) и в трёх видах: кэш
// был у двух, подписка на чужую вкладку — у двух, а обработчик «storage» не смотрел на
// ключ и сбрасывал кэш на ЛЮБОЕ изменение ЛЮБОГО ключа. Теперь правило одно
// (`sharedValue`, `lib/browser-store.ts`), и оно проверяется здесь — без браузера.

/** Источник «изменилось в другой вкладке» — как браузерное событие «storage». */
function foreignBus() {
  const handlers = new Set();
  return {
    subscribe: (h) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    fire: (key) => {
      for (const h of [...handlers]) h(key);
    },
  };
}

{
  const store = memStore();
  const bus = foreignBus();
  const notified = [];
  const applied = [];
  const value = sharedValue({
    key: "check.shared.list",
    fallback: [],
    parse: (raw) => {
      try {
        const v = JSON.parse(raw ?? "[]");
        return Array.isArray(v) ? v : [];
      } catch {
        return [];
      }
    },
    serialize: (ids) => (ids.length === 0 ? null : JSON.stringify(ids)),
    apply: (v) => applied.push(v),
    store,
    foreign: bus.subscribe,
  });

  eq(value.read().length, 0, "пустое хранилище — значение по умолчанию");
  const unsub = value.subscribe(() => notified.push("уведомление"));

  value.write([1, 2]);
  eq(value.read().length, 2, "своя запись видна сразу");
  eq(storeGet(store, "check.shared.list"), "[1,2]", "своя запись легла в хранилище");
  eq(notified.length, 1, "своя запись будит подписчиков");
  eq(value.read() === value.read(), true,
    "снимок кэширован — React не перерисовывает компонент зря");
  // ⚠️ СВОЯ запись применяет значение — тем же правилом, что и чужая вкладка. Пока
  // применение выполнял потребитель, правило «записал — примени» жило в двух местах, и
  // любой второй писатель значения записал бы его и НЕ применил.
  eq(applied.length, 1, "своя запись ПРИМЕНЯЕТ значение — правило у владельца, а не у потребителя");
  eq(applied[0][0], 1, "…с тем значением, которое записали");

  // Чужая вкладка: значение изменилось под нами.
  store.setItem("check.shared.list", "[3]");
  bus.fire("check.shared.list");
  eq(value.read()[0], 3, "чужая вкладка: значение перечитано");
  eq(notified.length, 2, "чужая вкладка будит подписчиков");
  eq(applied.length, 2, "и значение ПРИМЕНЕНО — тема применяется к документу");
  eq(applied[1][0], 3, "…с тем значением, которое пришло");

  // Чужой ключ — не наш: будить нечего.
  bus.fire("чужой.ключ");
  eq(notified.length, 2, "изменение ЧУЖОГО ключа не будит наших подписчиков");
  eq(applied.length, 2, "и значение не применяется");

  unsub();
  bus.fire("check.shared.list");
  eq(notified.length, 2, "отписавшийся подписчик больше не будится");

  // Один ключ — один экземпляр: два виджета с одним ключом видят одно значение.
  //
  // ⚠️ Параметры — ТЕ ЖЕ, что у первого вызова. Это и есть содержание правила: два
  // виджета с одним ключом (карма одной карточки в списке и в шапке) берут ОДНО
  // значение. Разные параметры — это уже другой случай, и он проверяется ниже.
  const again = sharedValue({
    key: "check.shared.list",
    fallback: [],
    parse: () => [],
    serialize: () => null,
    store,
    foreign: bus.subscribe,
  });
  eq(again === value, true, "один ключ — один экземпляр: два виджета видят одно значение");

  // ⚠️ Тот же ключ и ДРУГИЕ параметры — громкая ошибка, а не тихая подмена.
  //
  // Что было. Экземпляр на ключ отдавался первому вызову, а параметры следующего
  // выбрасывались МОЛЧА. Чем это грозит: подмена хранилища для проверки (`lib/theme.ts`,
  // `themeValue({ store, foreign })`) работает, только если значение с этим ключом ещё не
  // заведено. Стоит где-нибудь раньше создать его с настоящим браузерным хранилищем —
  // и проверка молча получит ЧУЖОЙ экземпляр: будет читать не то хранилище, которое
  // подставили, и проверять не то, что заявляет. Ровно та грабля, что уже записана в
  // проекте для `MAX_BATCH`: «гейт, который проверяет, что путь один, не должен через этот
  // путь идти».
  let threw = null;
  try {
    sharedValue({
      key: "check.shared.list",
      fallback: [],
      parse: () => [],
      serialize: () => null,
      store: memStore(),
      foreign: bus.subscribe,
    });
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  }
  eq(threw !== null, true, "тот же ключ и другое хранилище — громкая ошибка, а не тихая подмена");
  eq(String(threw).includes("check.shared.list"), true, "…и ошибка называет ключ");
}

// Браузерное событие «storage» — по своему ключу.
//
// ⚠️ Что здесь. Обработчик «storage» у потребителей был свой у каждого, и **ни один не смотрел
// на ключ**: любое изменение ЛЮБОГО ключа в ЛЮБОЙ вкладке сбрасывало кэш и будило всех
// подписчиков. А подписчиков на странице справочника много — звезда у каждой карточки. Теперь
// событие слушает владелец, и будит он только свой ключ.
{
  const bound = new Map();
  globalThis.window = {
    localStorage: memStore(),
    addEventListener: (type, fn) => bound.set(type, fn),
    removeEventListener: (type) => bound.delete(type),
  };
  const value = sharedValue({
    key: "check.shared.browser",
    fallback: 0,
    parse: (raw) => Number(raw) || 0,
    serialize: (v) => String(v),
  });
  const notified = [];
  const unsub = value.subscribe(() => notified.push("уведомление"));
  eq(bound.has("storage"), true, "браузерное событие «storage» слушает владелец");

  globalThis.window.localStorage.setItem("check.shared.browser", "5");
  bound.get("storage")({ key: "check.shared.browser" });
  eq(value.read(), 5, "чужая вкладка: значение изменилось и прочитано");
  eq(notified.length, 1, "и подписчики разбужены");

  bound.get("storage")({ key: "чужой.ключ" });
  eq(notified.length, 1, "изменение ЧУЖОГО ключа подписчиков не будит");
  bound.get("storage")({ key: null });
  eq(notified.length, 2, "а очистка хранилища задевает любой ключ");

  unsub();
  eq(bound.has("storage"), false, "отписался последний подписчик — слушатель снят");
  delete globalThis.window;
}

// Хранилище недоступно и мусор в хранилище — значение по умолчанию, а не падение.
{
  const bus = foreignBus();
  const broken = sharedValue({
    key: "check.shared.broken",
    fallback: 0,
    parse: (raw) => Number(raw) || 0,
    serialize: (v) => String(v),
    store: brokenStore,
    foreign: bus.subscribe,
  });
  eq(broken.read(), 0, "недоступное хранилище — значение по умолчанию, а не падение");
  broken.write(1);
  eq(broken.read(), 1, "запись в недоступное хранилище не роняет — значение живёт в кэше");

  const junk = memStore();
  junk.setItem("check.shared.junk", "{мусор");
  const bad = sharedValue({
    key: "check.shared.junk",
    fallback: [],
    parse: () => {
      throw new Error("мусор в хранилище");
    },
    serialize: () => null,
    store: junk,
    foreign: bus.subscribe,
  });
  eq(bad.read().length, 0, "мусор в хранилище — значение по умолчанию, а не падение");
}

// ── тема: одно правило ──────────────────────────────────────────────────────────────────
//
// ⚠️ Что здесь. Тема живёт в ДВУХ местах: в хранилище и в атрибуте `data-theme` на
// `<html>`. Правило «где лежит тема и как она применяется» было написано в трёх местах,
// и разъезд был уже: ключ и атрибут — словами в двух файлах, а чужая вкладка меняла
// надпись кнопки и НЕ применяла тему (интерфейс говорил одно, а показывал другое).
{
  globalThis.document = {
    documentElement: {
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      removeAttribute(k) {
        delete this.attrs[k];
      },
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
    },
  };
  eq(parseTheme(null), "auto", "мусор в хранилище — тема «авто»");
  eq(parseTheme("dark"), "dark", "сохранённая тема прочитана");
  eq(serializeTheme("auto"), null, "«авто» — это отсутствие выбора, а не третья тема");
  eq(serializeTheme("light"), "light", "выбор пишется строкой");

  applyTheme("dark");
  eq(document.documentElement.getAttribute("data-theme"), "dark", "тема применена к документу");
  applyTheme("auto");
  eq(document.documentElement.getAttribute("data-theme"), null, "«авто» снимает атрибут — решает система");

  const boot = themeBootScript();
  eq(boot.includes(THEME_KEY), true, "скрипт до первой отрисовки читает ТОТ ЖЕ ключ");
  eq(boot.includes('"data-theme"'), true, "…и ставит ТОТ ЖЕ атрибут");
  eq(boot.includes("localStorage.getItem"), true, "…и читает его из хранилища");

  // ⚠️ НАСТОЯЩИЙ дефект, который это закрывает. Чужая вкладка меняет тему — и страница в
  // этой вкладке обязана перекраситься. Раньше обработчик «storage» только сбрасывал кэш:
  // надпись кнопки менялась на «Тема: тёмная», а атрибут `data-theme` на документе
  // оставался прежним, и страница оставалась светлой. Интерфейс говорил одно, а
  // показывал другое.
  const store = memStore();
  const bus = foreignBus();
  const theme = themeValue({ store, foreign: bus.subscribe });
  const notified = [];
  theme.subscribe(() => notified.push("уведомление"));
  store.setItem(THEME_KEY, "dark");
  bus.fire(THEME_KEY);
  eq(document.documentElement.getAttribute("data-theme"), "dark",
    "чужая вкладка сменила тему — документ перекрашен, а не только надпись");
  eq(theme.read(), "dark", "и значение перечитано");
  eq(notified.length, 1, "и подписчики разбужены");

  // ⚠️ СВОЯ запись применяет тему так же, как чужая вкладка — и применяет её ВЛАДЕЛЕЦ.
  //
  // Что было. Применение выполнял потребитель (`components/ThemeSwitch.tsx` звал
  // `applyTheme` сам), а владелец применял тему только когда значение приходило из чужой
  // вкладки. То есть правило «записал — примени» было написано в двух местах, и половина
  // его жила у потребителя: любой второй писатель выбора темы записал бы его и НЕ
  // применил — надпись сказала бы «Тема: тёмная», а страница осталась бы светлой. Ровно тот
  // дефект, который `lib/theme.ts` объявляет закрытым.
  //
  // Теперь применяет владелец значения — оба пути, свои и чужие, одним правилом.
  theme.write("light");
  eq(document.documentElement.getAttribute("data-theme"), "light",
    "своя запись сменила тему — документ перекрашен (применяет владелец, а не потребитель)");
  eq(storeGet(store, THEME_KEY), "light", "…и выбор записан в хранилище");
  theme.write("auto");
  eq(document.documentElement.getAttribute("data-theme"), null,
    "«авто» снимает атрибут — и своей записью тоже");

  delete globalThis.document;
}

// ── сессия и очередь переживают перезагрузку ───────────────────────────────────────────
{
  const store = memStore();
  const s = { tripId: 42, writeToken: "tok", startedAtMs: 1000, nextSeq: 7 };
  eq(saveSession(store, s), true, "сессия сохранена");
  eq(JSON.stringify(loadSession(store)), JSON.stringify(s), "сессия прочиталась целой");
  eq(saveQueue(store, [point(0), point(1)]), true, "очередь сохранена");
  eq(loadQueue(store).length, 2, "очередь прочиталась целой");
  eq(clearSession(store), true, "сессия снята");
  eq(loadSession(store), null, "после снятия сессии её нет");
}

// ── мусор в хранилище не ломает запись ──────────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Значение очереди читалось как есть, без проверки на массив:
// JSON.parse любого мусора, и если это не массив — `queue.push(...)` падал, то есть
// запись поездки переставала работать целиком, а человек видел «нет связи».
{
  const store = memStore();
  store.raw.set(LS_QUEUE, "42");
  let threw = false;
  let queue = null;
  try { queue = loadQueue(store); } catch (e) { threw = true; fail(`мусор в очереди не должен бросать: ${e}`); }
  if (!threw) {
    Array.isArray(queue)
      ? ok("мусор в очереди — пустая очередь, а не падение")
      : fail("мусор в очереди прочитан не как массив");
  }
  store.raw.set(LS_QUEUE, "{не json");
  eq(loadQueue(store).length, 0, "нечитаемая очередь — пустая очередь");
  store.raw.set(LS_SESSION, "{не json");
  eq(loadSession(store), null, "нечитаемая сессия — сессии нет");
  store.raw.set(LS_SESSION, "[]");
  eq(loadSession(store), null, "сессия не-объект — сессии нет");
}

// ── мусор в хранилище не превращается в поездку ─────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Проверка «это объект» — это проверка формы, а не содержания:
// значение `{"tripId":42}` проходило как сессия, и у такой «сессии» не было ни номера
// поездки, ни токена записи, ни времени старта. Человек открывал страницу — а там «прошлая
// незакрытая поездка» и кнопка «Продолжить», и поездка эта не идёт никогда.
//
// ⚠️ Чем это обернулось. Отсюда точки уходили с `tripId = undefined` и `tMs = NaN` (время
// старта — тоже `undefined`). Сервер такую точку не принимает и отклоняет ПАЧКУ целиком, а
// плохая точка остаётся в очереди навсегда (снимаются только ОТПРАВЛЕННЫЕ) — то есть
// блокирует доставку всех остальных точек поездки, а человек читает «сервер не принял точки:
// сами они не уйдут». Причина была не на сервере, и назвать её отказом сервера — значит
// соврать, где беда.
//
// ⚠️ И вторая половина того же класса. Элементы очереди проверяются ТОЙ ЖЕ проверкой, что
// принимает сервер: иначе испорченная точка осталась бы в очереди и заблокировала бы
// доставку остальных — навсегда, и по той же лжи.
{
  const store = memStore();

  store.raw.set(LS_SESSION, JSON.stringify({ tripId: 42 }));
  eq(loadSession(store), null, "сессия без токена и времени старта — сессии нет");
  store.raw.set(
    LS_SESSION,
    JSON.stringify({ tripId: 42, writeToken: "t", startedAtMs: 1, nextSeq: "x" }),
  );
  eq(loadSession(store), null, "сессия с нечисловым счётчиком точек — сессии нет");
  store.raw.set(
    LS_SESSION,
    JSON.stringify({ tripId: 42, writeToken: "t", startedAtMs: 1, nextSeq: 0 }),
  );
  eq(loadSession(store) !== null, true, "целая сессия — сессия");

  store.raw.set(LS_QUEUE, JSON.stringify([point(0), null, point(1)]));
  eq(loadQueue(store).length, 2, "испорченный элемент очереди отброшен");
  store.raw.set(LS_QUEUE, JSON.stringify([{ seq: 0, point: { tMs: 1, latE7: null } }]));
  eq(loadQueue(store).length, 0, "точка с не-числовой координатой в очереди отброшена");
  store.raw.set(LS_QUEUE, JSON.stringify([{ seq: -1, point: point(0).point }]));
  eq(loadQueue(store).length, 0, "точка с отрицательным номером в очереди отброшена");

  // Главное свойство: в очереди остаются только те точки, которые сервер примет.
  store.raw.set(LS_QUEUE, JSON.stringify([point(0), { seq: 1, point: { tMs: 1 } }, point(2)]));
  const kept = loadQueue(store);
  eq(
    kept.every((q) => pointAccepted(q.point)),
    true,
    "в очереди остались только точки, которые сервер примет",
  );
}

// ── испорченная точка не блокирует доставку остальных ─────────────────────────────────
//
// ⚠️ Что здесь проверяется. Сервер отклоняет ПАЧКУ целиком, если плоха хотя бы одна точка в
// ней, а снять плохую точку с очереди можно только вместе с ОТПРАВЛЕННОЙ пачкой. То есть
// плохая точка в очереди — это не «потерянная точка», а КЛИНОВ, который не даёт уехать ни
// одной другой: отказ 4xx клиент считает постоянным (`isPermanentFailure`), и человек читает
// «сервер не принял точки: сами они не уйдут, поездку лучше закрыть».
//
// Проверяется ровно то свойство, ради которого всё и затевалось: очередь, восстановленная из
// хранилища, уходит ЦЕЛИКОМ — то есть мусор в ней не стоит остальных точек.
{
  const store = memStore();
  store.raw.set(LS_QUEUE, JSON.stringify([point(0), { seq: 1, point: { tMs: 1 } }, point(2)]));
  const queue = loadQueue(store);
  const sent = [];
  const runner = createQueueRunner(async (batch) => {
    sent.push(...batch.map((b) => b.seq));
  });
  const d = await runner.send(queue);
  eq(d.complete, true, "очередь из хранилища уходит целиком");
  eq(sent.length, 2, "ушли все годные точки");
  eq(sent.join(","), "0,2", "ушли именно те точки, которые сервер примет");
}

// ── очередь уходит пачками по пределу сервера ──────────────────────────────────────────
{
  const max = 500;
  const queue = Array.from({ length: 1200 }, (_, i) => point(i));
  const sizes = [];
  const runner = createQueueRunner(async (batch) => { sizes.push(batch.length); }, max);
  const delivery = await runner.send(queue);
  eq(delivery.sent, 1200, "ушли все точки очереди");
  eq(delivery.left, 0, "очередь опустела");
  eq(delivery.complete, true, "доставка полная");
  eq(sizes.join(","), "500,500,200", "очередь режется пачками по пределу сервера");
  eq(queue.length, 0, "отправленные точки сняты с очереди");
}

// ── обрыв связи: очередь не теряется ───────────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Очередь — единственное место, где лежат неотправленные точки,
// и потерять их нельзя: на сервере их нет, а человек уже едет.
{
  const queue = [point(0), point(1)];
  const runner = createQueueRunner(async () => { throw new Error("нет связи"); });
  const delivery = await runner.send(queue);
  eq(delivery.complete, false, "доставка неполная");
  eq(delivery.left, 2, "при обрыве остались все точки");
  eq(queue.length, 2, "при обрыве очередь не тронута");
  eq(delivery.failure?.kind, "offline", "обрыв связи опознан как обрыв, а не как отказ");
}

// ── СЕРВЕР ОТКАЗАЛ — ЭТО НЕ ОБРЫВ СВЯЗИ (регрессия) ────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Отправитель очереди ловил ЛЮБУЮ ошибку и оставлял точки в
// очереди, а потребитель писал человеку одно: «нет связи — точки копятся и уйдут сами».
// То есть сервер, ответивший «поездка уже закрыта» или «поездка не найдена», получал
// текст про связь: человек уходил с экрана, думая, что запись идёт и точки дойдут, — а
// они не дойдут никогда, потому что те же точки сервер отвергнет и снова. Обещание,
// которого не будет, — это ложь, а не «штатное состояние».
//
// На старой реализации (любая ошибка → «нет связи») этот сценарий красный: отказа сервера
// и обрыва связи не различить, `failure` не существует.
{
  const queue = [point(0), point(1)];
  const runner = createQueueRunner(async () => {
    throw new ServerRefusal(409, "Поездка уже закрыта.");
  });
  const delivery = await runner.send(queue);
  eq(delivery.complete, false, "доставка неполная");
  eq(delivery.failure?.kind, "refused", "отказ сервера опознан как отказ, а не как обрыв");
  eq(delivery.failure?.reason, "Поездка уже закрыта.", "слова сервера сохранены");
  eq(queue.length, 2, "точки остались в очереди — их нельзя терять");
}

// ── сбой сервера (5xx) — временная беда, а не окончательный отказ ──────────────────────
//
// ⚠️ Почему 5xx отдельно от 4xx. 4xx — сервер ПОНЯЛ запрос и отказал: те же точки он не
// примет больше никогда. 5xx — сервер сбойнул, и при повторе он мог бы принять: обещать
// человеку, что точки «не уйдут никогда», здесь так же неправда, как и обратное.
{
  const runner = createQueueRunner(async () => { throw new ServerRefusal(500, "Internal Server Error"); });
  const delivery = await runner.send([point(0)]);
  eq(delivery.failure?.kind, "server-error", "сбой сервера — временная беда, а не окончательный отказ");
}

// ── закрытие поездки, ОТВЕРГНУТОЕ сервером, — не «связь оборвалась» ─────────────────────
//
// ⚠️ Что здесь проверяется. Закрытие, которое сервер отверг, и обрыв связи — разные беды:
// при обрыве поездка осталась ОТКРОКОЙ на сервере (её закроет регламент через шесть часов
// и откроет маршрут контакту), а при отказе повтор не поможет. Пока различения не было,
// вызывающий писал «связь оборвалась» на любой отказ — то есть врал о том, что делать
// дальше.
{
  const runner = createQueueRunner(async () => {});
  const res = await deliverThenClose([point(0)], runner, async () => {
    throw new ServerRefusal(404, "Поездка не найдена.");
  });
  eq(res.closed, false, "закрытие не дошло — об этом сказано честно");
  eq(res.closeFailure?.kind, "refused", "отказ сервера опознан как отказ, а не как обрыв");
  eq(res.closeFailure?.reason, "Поездка не найдена.", "слова сервера сохранены");
  eq(res.delivery.complete, true, "точки при этом ушли");
}

// ── обрыв связи при закрытии — прежние слова, прежнее поведение ─────────────────────────
{
  const runner = createQueueRunner(async () => {});
  const res = await deliverThenClose([point(0)], runner, async () => { throw new Error("нет связи"); });
  eq(res.closed, false, "закрытие не дошло");
  eq(res.closeFailure?.kind, "offline", "обрыв связи опознан как обрыв");
}

// ── отказ сервера — НАВСЕГДА: повтор его не лечит (правило одно) ───────────────────────
//
// ⚠️ Что здесь проверяется. Вид отказа — обрыв связи, сбой сервера или отказ сервера —
// это правило, и оно было написано дважды в одном файле (`components/TripRecorder.tsx`).
// Разошлись копии так: слова про доставку точек знали, что отказ сервера — навсегда
// («сами они не уйдут»), а слова про закрытие поездки предлагали тот же отказ повторить
// («попробуйте закрыть поездку ещё раз»). Поведение у копий было одно, а советы —
// противоположные, и человек получал бессмысленный для отказа совет.
//
// Правило теперь одно и у владельца (`isPermanentFailure`, `lib/track-client.ts`), а
// потребитель берёт его оттуда: правка правила ничего не скажет потребителю, если у него
// будет своя копия.
{
  eq(isPermanentFailure(null), false, "отказа нет — отказа и не было");
  eq(isPermanentFailure({ kind: "offline", reason: "" }), false, "обрыв связи пройдёт сам");
  eq(isPermanentFailure({ kind: "server-error", reason: "" }), false, "сбой сервера пройдёт сам");
  eq(
    isPermanentFailure({ kind: "refused", reason: "Поездка уже закрыта." }),
    true,
    "отказ сервера — навсегда: те же данные будут отвергнуты снова",
  );
}

// ── неудачное закрытие и неудачная доставка — РАЗНЫЕ правды, и обе читаются ──────────────
//
// ⚠️ Что здесь проверяется. Итог доставки и причина неудачного закрытия — два разных
// факта, и экран должен уметь сказать о каждом. Пока закрытие не дошло, сообщение
// утверждало «точки ушли» — даже когда доставка тоже не прошла, и точки остались в
// очереди. Человек верил, что маршрут записан, а в базе его не было.
//
// Теперь итог доставки читается ВМЕСТЕ с причиной неудачи закрытия — и оба возвращаются.
{
  const runner = createQueueRunner(async () => {
    throw new ServerRefusal(409, "Поездка уже закрыта.");
  });
  const res = await deliverThenClose([point(0)], runner, async () => {
    throw new ServerRefusal(409, "Поездка уже закрыта.");
  });
  eq(res.closed, false, "закрытие не дошло");
  eq(res.closeFailure?.kind, "refused", "причина неудачного закрытия названа");
  eq(res.delivery.complete, false, "доставка тоже не прошла — об этом экран должен сказать");
  eq(res.delivery.failure?.kind, "refused", "и это тот же отказ сервера, а не обрыв связи");
  eq(
    isPermanentFailure(res.closeFailure),
    true,
    "повтор закрытия не поможет — и экран не должен советовать его",
  );
}

// ── обрыв связи на второй пачке: первая — принята ──────────────────────────────────────
{
  const max = 2;
  const queue = [point(0), point(1), point(2), point(3)];
  let calls = 0;
  const runner = createQueueRunner(async () => {
    calls += 1;
    if (calls === 2) throw new Error("нет связи");
  }, max);
  const delivery = await runner.send(queue);
  eq(delivery.sent, 2, "принятая пачка засчитана");
  eq(delivery.left, 2, "непринятая — осталась в очереди");
  eq(queue.length, 2, "в очереди осталось ровно непринятое");
}

// ── отправки идут по одной: вторая ждёт первую ─────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Раньше вторая отправка видела «занято» и УХОДИЛА, ничего не
// сделав, — её точки оставались в очереди. Теперь она ждёт первую и забирает остаток.
{
  const queue = [point(0), point(1)];
  const order = [];
  let release;
  const gate = new Promise((res) => { release = res; });
  const runner = createQueueRunner(async (batch) => {
    order.push(`send:${batch.length}`);
    if (order.length === 1) await gate;
  });
  const first = runner.send(queue);
  const second = runner.send(queue);
  await new Promise((res) => setTimeout(res, 10));
  eq(order.length, 1, "вторая отправка ждёт первую, а не идёт следом");
  release();
  const [d1, d2] = await Promise.all([first, second]);
  eq(queue.length, 0, "очередь опустела после обеих отправок");
  eq(d1.sent + d2.sent, 2, "каждая точка ушла ровно один раз");
  eq(order.length, 1, "вторая отправка не дублирует: очередь уже пуста");
}

// ── вторая отправка забирает остаток, а не уходит молча ─────────────────────────────────
//
// ⚠️ Что здесь проверяется. Это и есть та самая поломка, из-за которой точки терялись:
// отправка, которой «занято», выходила молча и оставляла очередь ждать следующего
// таймера — а до него могло и не дойти.
{
  const queue = [point(0), point(1), point(2)];
  let calls = 0;
  const runner = createQueueRunner(async () => {
    calls += 1;
    if (calls === 1) throw new Error("нет связи");
  }, 1);
  const first = runner.send(queue);
  const second = runner.send(queue);
  const [d1, d2] = await Promise.all([first, second]);
  eq(d1.complete, false, "первая отправка не удалась — связь пропала");
  eq(d1.left, 3, "после обрыва в очереди остались все три точки");
  eq(d2.complete, true, "вторая отправка ушла за остатком, а не вышла молча");
  eq(d2.sent, 3, "остаток ушёл целиком");
  eq(queue.length, 0, "очередь опустела");
}

// ── закрытие поездки не обгоняет отправку ──────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется — главный сценарий. Закрытая поездка точки не принимает:
// сервер отвечает «поездка уже закрыта». Значит, закрытие обязано идти ПОСЛЕ того, как
// очередь ушла, — иначе точки, записанные до нажатия «завершить», терялись навсегда, а
// человек видел «Поездка завершена» и счётчик точек, часть которых никто не получил.
{
  const queue = [point(0), point(1)];
  const order = [];
  let release;
  const gate = new Promise((res) => { release = res; });
  const runner = createQueueRunner(async (batch) => {
    order.push("points");
    await gate;
  });
  const closing = deliverThenClose(queue, runner, async () => { order.push("close"); });
  await new Promise((res) => setTimeout(res, 10));
  eq(order.length, 1, "поездка не закрыта, пока очередь в пути");
  release();
  const res = await closing;
  eq(order.join(","), "points,close", "сначала ушли точки, потом закрылась поездка");
  eq(res.delivery.complete, true, "доставка полная");
  eq(res.closed, true, "поездка закрыта");
}

// ── обрыв связи при завершении: поездка закрывается, но это сказано честно ───────────
//
// ⚠️ Что здесь проверяется. «Поездка закрыта, потому что человек её закрыл» — решение
// человека, а не следствие связи: закрывать надо и при обрыве. Но вызывающий обязан знать,
// что точки не ушли, — иначе он скажет человеку «точки уйдут сами», а уйти им уже некуда.
{
  const queue = [point(0)];
  const runner = createQueueRunner(async () => { throw new Error("нет связи"); });
  const res = await deliverThenClose(queue, runner, async () => {});
  eq(res.closed, true, "при обрыве связи поездка всё равно закрыта");
  eq(res.delivery.complete, false, "но вызывающий знает, что точки не ушли");
  eq(res.delivery.left, 1, "неотправленная точка осталась в очереди");
}

// ── обрыв при самом закрытии: поездку закроет сервер ───────────────────────────────────
{
  const queue = [point(0)];
  const runner = createQueueRunner(async () => {});
  const res = await deliverThenClose(queue, runner, async () => { throw new Error("нет связи"); });
  eq(res.closed, false, "закрытие не дошло — об этом сказано честно");
  eq(res.delivery.complete, true, "точки при этом ушли");
}

// ── ЗАВЕРШЕНИЕ ПОЕЗДКИ: ВТОРОЕ ЗАКРЫТИЕ НЕ НАЧИНАЕТСЯ (регрессия) ──────────────────────────
//
// ⚠️ Что здесь проверяется. Кнопка «Завершить поездку» и автозавершение по лестнице
// напоминаний могут сработать одновременно, и человек может нажать её дважды на медленной сети.
// Замка не было, и второй вызов видел `session.current` УЖЕ СНЯТЫМ первым вызовом — то есть
// пропускал всю работу: очередь точек не уходила, поездка на сервере не закрывалась, а экран уже
// показывал «Поездка завершена». И хуже того: второй вызов успевал снять сессию поездки из
// ХРАНИЛИЩА, пока первое закрытие ещё шло, — то есть если закрытие не дошло, поездку было уже
// нечем закрыть (регламент закроет её через шесть часов как `abandoned`, а такая поездка
// раскрывает маршрут доверенному контакту).
//
// Правило — у владельца (`createCloseLock`, `lib/track-client.ts`), и здесь оно проверяется
// НАСТЯЩИМ замком: два закрытия, второе — пока первое ещё идёт.
{
  const store = memStore();
  saveSession(store, { tripId: 42, writeToken: "tok", startedAtMs: 1000, nextSeq: 7 });
  const lock = createCloseLock();
  let closeCalls = 0;
  let release;
  const held = new Promise((res) => { release = res; });

  // Первое закрытие — идёт (сеть медленная).
  const first = (async () => {
    if (!lock.take()) return "skipped";
    try {
      await deliverThenClose([], createQueueRunner(async () => {}), async () => {
        closeCalls += 1;
        await held;
      });
      clearSession(store);
      return "closed";
    } finally {
      lock.release();
    }
  })();

  await new Promise((res) => setTimeout(res, 10));

  // Второе закрытие — «человек нажал ещё раз», пока первое не дошло.
  const second = (async () => {
    if (!lock.take()) return "skipped";
    try {
      await deliverThenClose([], createQueueRunner(async () => {}), async () => { closeCalls += 1; });
      clearSession(store);
      return "closed";
    } finally {
      lock.release();
    }
  })();

  eq(await second, "skipped", "второе закрытие не начинается, пока идёт первое");
  eq(closeCalls, 1, "серверу ушёл ровно один запрос закрытия");
  eq(
    storeGet(store, LS_SESSION) !== null,
    true,
    "сессия поездки на месте: второе закрытие её не сняло, пока первое идёт",
  );
  release();
  eq(await first, "closed", "первое закрытие дошло");
  eq(storeGet(store, LS_SESSION), null, "после закрытия сессия снята");
}

// ── лестница напоминаний: часы неподвижности ─────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Лестница «вы ещё записываете?» — половина «мёртвой руки»
// (M0.A §5.3): она различает «человек забыл выключить запись» и «человек пропал», а
// различить их можно только вопросом самому человеку.
//
// Часы жили тремя `useRef` прямо в компоненте, и из-за этого правило «когда спросить» было
// написано в четырёх местах сразу и НЕ ПЕРЕЖИВАЛО РАЗРЫВ ЗАПИСИ: поездка переживает
// перезагрузку страницы (сессия лежит в хранилище), а после перезагрузки отсчёт был пуст —
// и лестница не срабатывала никогда, до первого зафиксированного движения. Человек мог
// забыть выключить запись, а поездка висела до серверного автозакрытия через шесть часов.
//
// Правило вынесено в `lib/track-idle.ts`, и проверяется оно детерминированно: время —
// аргумент, а не часы.

// ── лестница молчит, пока нет поездки ───────────────────────────────────────────────────
//
// Отсчёт не начат — лестница спит. Это не «молчание напоминаний», а «нет поездки».
{
  const s = newIdleState();
  eq(idleTick(s, 0), "wait", "без поездки лестница молчит");
  eq(idleTick(s, IDLE.firstMs * 10), "wait", "без поездки лестница молчит и через десять порогов");
  eq(s.nags, 0, "без поездки напоминаний не было");
}

// ── лестница спрашивает после первого порога и доводит до автозавершения ─────────────────
{
  const s = newIdleState();
  idleReset(s, 0);
  eq(idleTick(s, IDLE.firstMs - 1), "wait", "до первого порога лестница молчит");
  eq(idleTick(s, IDLE.firstMs), "nag", "на пороге — первое напоминание");
  eq(s.nags, 1, "посчитано одно напоминание");
  eq(idleTick(s, IDLE.firstMs + IDLE.repeatMs - 1), "wait", "между напоминаниями пауза");
  eq(idleTick(s, IDLE.firstMs + IDLE.repeatMs), "nag", "второе напоминание");
  eq(s.nags, 2, "посчитано два напоминания");
  eq(idleTick(s, IDLE.firstMs + IDLE.repeatMs * 2), "nag", "третье напоминание");
  eq(s.nags, 3, "посчитано три напоминания");
  eq(idleTick(s, IDLE.firstMs + IDLE.repeatMs * 3), "auto-finish", "после третьего — автозавершение");
}

// ── РАЗРЫВ ЗАПИСИ НЕ УБИВАЕТ ЛЕСТНИЦУ (регрессия) ───────────────────────────────────────
//
// ⚠️ Это главный сценарий. Запись рвётся на разрыве: приложение ушло в фон, страница была
// перезагружена, телефон перезапустился. В разрыве мы НЕ ЗНАЕМ, стоял человек или ехал, —
// и потому молчание считается заново с момента, когда наблюдение возобновилось.
//
// На старой реализации (часы в компоненте, `resume()` отсчёт не запускал) лестница после
// разрыва не срабатывала НИКОГДА: отсчёт был пуст, и до первого зафиксированного движения
// вопрос «вы ещё записываете?» не задавался. Человек забывал выключить запись — а поездка
// висела до серверного автозакрытия через шесть часов.
{
  const s = newIdleState();
  idleReset(s, 0);
  eq(idleTick(s, IDLE.firstMs), "nag", "до разрыва лестница спрашивает");

  // Разрыв: поездка закрылась, наблюдение прекратилось.
  idleClear(s);
  eq(idleTick(s, IDLE.firstMs * 10), "wait", "в разрыве лестница молчит");

  // Наблюдение возобновилось: отсчёт начинается заново.
  const resumed = IDLE.firstMs * 10;
  idleReset(s, resumed);
  eq(idleTick(s, resumed + IDLE.firstMs - 1), "wait", "после возобновления лестница ждёт свой порог");
  eq(idleTick(s, resumed + IDLE.firstMs), "nag", "после возобновления лестница СПРАШИВАЕТ");
  eq(s.nags, 1, "после возобновления напоминание первое, а не продолжение старого счёта");
}

// ── движение и ответ человека сбрасывают лестницу ────────────────────────────────────────
{
  const s = newIdleState();
  idleReset(s, 0);
  eq(idleTick(s, IDLE.firstMs), "nag", "лестница спросила");
  // Человек поехал — лестница начинается заново, и вопрос сбрасывается.
  idleReset(s, IDLE.firstMs);
  eq(s.nags, 0, "движение сбрасывает счётчик напоминаний");
  eq(idleTick(s, IDLE.firstMs + IDLE.firstMs - 1), "wait", "после движения лестница ждёт заново");
  eq(idleTick(s, IDLE.firstMs + IDLE.firstMs), "nag", "после движения лестница спрашивает снова");
}

// ── ОТВЕТ «Я ЗДЕСЬ» ДОХОДИТ ДО СЕРВЕРА (регрессия) ───────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Нажатие «я здесь» обязано сказать серверу, что человек на
// месте: пока сервер не знает, его лестница «мёртвой руки» живёт своей жизнью — 20 минут
// без точек поднимают тревогу, а ещё 10 минут ОТКРЫВАЮТ маршрут доверенному контакту
// (`docs/SHARING.md`).
//
// Прежде сброс лестницы стоял ДО отправки, а сама отправка шла с `.catch(() => {})`: отказ
// глотался молча, и человек видел «вопрос снят», хотя сервер его не услышал. То есть ответил
// человек, а маршрут всё равно раскрывали контакту.
{
  const s = newIdleState();
  idleReset(s, 0);
  eq(idleTick(s, IDLE.firstMs), "nag", "лестница спросила");

  const said = [];
  const r = await answerStillHere(s, async () => { said.push("ok"); }, 1000);
  eq(r.ok, true, "ответ дошёл — сброс");
  eq(said.length, 1, "серверу сказано ровно один раз");
  eq(s.nags, 0, "вопрос снят: счётчик напоминаний обнулён");
  eq(s.stillSince, 1000, "отсчёт неподвижности начат заново — с момента ответа");
  eq(idleTick(s, 1000 + IDLE.firstMs - 1), "wait", "после ответа лестница ждёт заново");
}

// ── ответ «я здесь» НЕ дошёл: лестница не сброшена, вопрос остаётся ─────────────────────
//
// ⚠️ Это второй главный сценарий, и он — про честность. Сервер не услышал человека: значит
// его тревога не снята, и вопрос перед человеком должен ОСТАТЬСЯ (нажать можно ещё раз), а
// не исчезнуть вместе с ложным «всё в порядке».
{
  const s = newIdleState();
  idleReset(s, 0);
  eq(idleTick(s, IDLE.firstMs), "nag", "лестница спросила");

  const r = await answerStillHere(s, async () => { throw new Error("нет связи"); }, 1000);
  eq(r.ok, false, "ответ не дошёл — это сказано, а не проглочено");
  eq(r.error instanceof Error, true, "причина отказа не потеряна — её можно показать человеку");
  eq(s.nags, 1, "вопрос остался: лестница не сброшена");
  eq(s.stillSince, 0, "отсчёт неподвижности продолжается — человек не ответил серверу");
  eq(idleTick(s, IDLE.firstMs + IDLE.repeatMs), "nag", "лестница спрашивает снова: ответ не дошёл");
  eq(s.nags, 2, "вопрос задаётся дальше — сервер не услышал, значит и человек не ответил");
}

// ── сервер ОТКАЗАЛ ответ «я здесь» — это тоже не «всё в порядке» ─────────────────────────
//
// ⚠️ Отказ сервера (4xx) — не обрыв связи, но ответ всё равно НЕ дошёл: тревога на сервере
// не снята. Различие только в словах, которые видит человек.
{
  const s = newIdleState();
  idleReset(s, 0);
  const r = await answerStillHere(
    s,
    async () => { throw new ServerRefusal(404, "Поездка не найдена."); },
    1000,
  );
  eq(r.ok, false, "отказ сервера — тоже «ответ не дошёл»");
  eq(r.error instanceof ServerRefusal, true, "вид отказа различим: сервер ответил, а не молчит");
  eq(s.nags, 0, "лестница не сбрасывалась — ответа не было");
}

// ── ЗАПРОС ИЗ БРАУЗЕРА: СЕТЬ И ПРИЧИНА ОТКАЗА (регрессия) ───────────────────────────────
//
// ⚠️ Это второй главный сценарий. Правило «сеть, разбор тела и причина отказа — в одном
// месте» (`lib/client-post.ts`) проверяется настоящим вызовом: подставляется своя `fetch`,
// которая отвечает как сервер — отказом с причиной, отказом без причины, не-JSON телом —
// или роняет, как обрыв связи.
//
// На старой реализации (свой `fetch` в каждом компоненте) два места — отметка о вызове и
// заявка «это мой бизнес» — НЕ ловили обрыв: исключение уходило из обработчика нажатия
// в никуда (вызывался он через `void`), и человек видел ровно ничего. И тело ответа в обоих
// местах не читалось вовсе — то есть причина отказа терялась.
{
  const realFetch = globalThis.fetch;

  /** Ответ сервера: статус, тело и — по желанию — «тело не JSON». */
  const reply = (status, body, notJson = false) => {
    globalThis.fetch = async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (notJson) throw new SyntaxError("Unexpected token < in JSON");
        return body;
      },
    });
  };

  /** Обрыв связи: `fetch` бросает, как это делает браузер при потере сети. */
  const broken = () => {
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
  };

  try {
    // 1. Успех: сервер ответил — ошибки нет, тело на месте.
    reply(200, { ok: true, worker: { id: 7 } });
    const good = await postJson("/api/probe", { action: "x" });
    eq(good.ok, true, "успех: запрос прошёл");
    eq(good.error, null, "успех: причины отказа нет");
    eq(good.offline, false, "успех: связь не рвалась");
    eq(good.body.worker.id, 7, "успех: тело ответа разобрано");

    // 2. Отказ с причиной: причина СЕРВЕРА доезжает до человека.
    reply(409, { error: "У этой карточки уже есть владелец" });
    const refused = await postJson("/api/probe", { action: "x" });
    eq(refused.ok, false, "отказ: запрос не прошёл");
    eq(refused.offline, false, "отказ: сервер ответил, связь не рвалась");
    eq(refused.error, "У этой карточки уже есть владелец", "отказ: причина сервера не потеряна");

    // 3. Отказ без причины: запасной текст, а не тишина.
    reply(400, {});
    const bare = await postJson("/api/probe", { action: "x" });
    eq(bare.ok, false, "отказ без причины: запрос не прошёл");
    eq(bare.error, "не получилось — попробуйте ещё раз", "отказ без причины: есть запасной текст");

    // 4. Тело не JSON — не падение: пустое тело и запасной текст.
    reply(500, null, true);
    const garbage = await postJson("/api/probe", { action: "x" });
    eq(garbage.ok, false, "не-JSON тело: запрос не прошёл");
    eq(garbage.error, "не получилось — попробуйте ещё раз", "не-JSON тело: есть запасной текст");

    // 5. Обрыв связи — ОТДЕЛЬНЫЙ исход: сервера не было, значит и причины отказа нет.
    broken();
    const offline = await postJson("/api/probe", { action: "x" });
    eq(offline.ok, false, "обрыв: запрос не прошёл");
    eq(offline.offline, true, "обрыв: связь рвалась");
    eq(offline.error, "нет связи — попробуйте ещё раз", "обрыв: есть текст про связь");

    // 6. Свои тексты — у каждого места свои слова (кабинет персонала и кабинет владельца
    //    говорят по-разному), а механизм при этом один.
    broken();
    const own = await postJson("/api/probe", { action: "x" }, { notOk: "не получилось", offline: "нет связи" });
    eq(own.error, "нет связи", "свои тексты: текст про связь свой");
    reply(403, {});
    const own2 = await postJson("/api/probe", { action: "x" }, { notOk: "не получилось", offline: "нет связи" });
    eq(own2.error, "не получилось", "свои тексты: текст об отказе свой");

    // 7. `keepalive` — запрос, который должен ПЕРЕЖИТЬ уход со страницы (нажатие на `tel:`
    //    уводит браузер в звонилку, страница уходит в фон), помечается флагом; обычный — нет.
    //
    //    ⚠️ Почему это проверяется здесь, а не только в коде: флаг легко потерять при правке
    //    общего помощника — и тогда отметка о звонке молча пропала бы ровно в тот момент, когда
    //    страница уходит в фон, то есть когда она нужнее всего.
    let seen = null;
    globalThis.fetch = async (_url, init) => {
      seen = init;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    await postJson("/api/probe", { action: "x" }, {}, { keepalive: true });
    eq(seen.keepalive, true, "keepalive: запрос помечен — он переживает уход со страницы");
    await postJson("/api/probe", { action: "x" });
    eq(seen.keepalive, false, "keepalive: обычный запрос не помечен");

    // 8. Тело ответа, которое разобралось в `null`, — НЕ обрыв связи.
    //
    // ⚠️ Что здесь проверяется. `response.json()` разбирает тело БЕЗ ОШИБКИ, если тело —
    // JSON-литерал `null` (ведь `null` — валидный JSON), и возвращает `null`, а не объект.
    // Приведение `as Record<string, unknown>` — ложь времени компиляции: в рантайме тело —
    // `null`, и `body.error` бросал `TypeError`. А этот бросок ловил ВНЕШНИЙ `catch` —
    // тот, что честно различает «связь оборвалась». То есть сервер ОТВЕТИЛ, а человек
    // читал «нет связи — попробуйте ещё раз»: отказ выдавался за обрыв.
    //
    // На старой реализации это было падением внутри `postJson`, и внешний `catch` превращал
    // его в `offline: true`.
    reply(500, null);
    const nullBody = await postJson("/api/probe", { action: "x" });
    eq(nullBody.ok, false, "тело null: запрос не прошёл");
    eq(nullBody.offline, false, "тело null: сервер ответил — это не обрыв связи");
    eq(nullBody.error, "не получилось — попробуйте ещё раз", "тело null: есть запасной текст");
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── ТЕЛО ЗАПРОСА И ТЕЛО ОТВЕТА: РАЗБОР БЕЗ ПАДЕНИЯ (регрессия) ──────────────────────────
//
// ⚠️ Что здесь проверяется. «Прочитать тело запроса» — правило одно на продукт, и владелец
// у него теперь один (`readJsonBody`, `lib/request-input.ts`). Пока правило было написано в
// одиннадцати роутах, причём каждое по-своему, гейт молчал.
//
// ⚠️ Почему это регрессия, а не описание. `request.json()` разбирает тело БЕЗ ОШИБКИ, если
// тело — JSON-литерал `null`: `null` ведь тоже валидный JSON. И возвращает он `null`, а не
// объект. Приведение `as Record<string, unknown>` — ложь времени компиляции: в рантайме
// `body` — `null`, и следующая же строка роута (`body.entryId`) бросала `TypeError`.
// Исключение уходило наружу пятисоткой — в том числе на ПУБЛИЧНЫЕ эндпоинты, не требующие
// входа (карма, краудсигнал, звёзды, вызов, комментарий, предложение номера, поездка).
//
// Канон проекта это уже запрещал — для другого случая, тем же модулем: «значение, которое
// база не примет, не должно доезжать до запроса» (`lib/request-input.ts`, шапка).
//
// Здесь правило проверяется настоящим вызовом: подставляется `Request` с телом `null` —
// и видно, что владелец отвечает отказом, а не падением.
{
  /** Запрос с указанным телом — как его пришлёт браузер или бот. */
  const withBody = (raw) =>
    new Request("http://localhost/api/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });

  // 1. Тело `null` — валидный JSON, но объектом не является: тела нет.
  {
    const body = await readJsonBody(withBody("null"));
    eq(body, null, "тело null: тела нет — отказ, а не падение");
  }

  // 2. Тело не JSON — тела нет.
  {
    const body = await readJsonBody(withBody("не json"));
    eq(body, null, "тело не JSON: тела нет — отказ, а не падение");
  }

  // 3. Пустое тело — тела нет.
  {
    const body = await readJsonBody(
      new Request("http://localhost/api/probe", { method: "POST" }),
    );
    eq(body, null, "пустое тело: тела нет — отказ, а не падение");
  }

  // 4. Объект — поля на месте.
  {
    const body = await readJsonBody(withBody(JSON.stringify({ entryId: 42, phone: "+7 912" })));
    eq(body?.entryId, 42, "тело-объект: поле читается");
    eq(body?.phone, "+7 912", "тело-объект: второе поле читается");
  }

  // 5. Массив — тело БЕЗ ПОЛЕЙ: именованные чтения дают `undefined`, как у пустого объекта.
  //    Раньше здесь был массив, и `body.entryId` у него давал `undefined` — то же самое.
  {
    const body = await readJsonBody(withBody(JSON.stringify([1, 2, 3])));
    eq(body?.entryId, undefined, "тело-массив: именованное поле не читается, но и не падает");
  }

  // 6. Примитив — тоже тело без полей.
  {
    const body = await readJsonBody(withBody("5"));
    eq(body?.entryId, undefined, "тело-примитив: именованное поле не читается, но и не падает");
  }
}

// ── ТЕЛО ОТВЕТА: ОДИН ВЛАДЕЛЕЦ ЧТЕНИЯ (регрессия) ───────────────────────────────────────
//
// ⚠️ Что здесь проверяется. «Прочитать тело ОТВЕТА» — правило одно на продукт, и владелец у
// него теперь один (`readAnswerBody`, `lib/answer.ts`). Пока правила не было, тело ответа
// читали ДЕСЯТЬ раз в ВОСЬМИ компонентах, и каждое место писало своё:
//
//   const j = (await r.json()) as { error?: string };
//
// ⚠️ Почему это регрессия, а не описание. `response.json()` разбирает тело БЕЗ ОШИБКИ, если
// тело — JSON-литерал `null` (ведь `null` — валидный JSON), и возвращает `null`, а не объект.
// Приведение `as {…}` — ложь времени компиляции: в рантайме тело — `null`, и следующая
// строка (`j.error`) бросала `TypeError`. А этот бросок ловил ВНЕШНИЙ `catch` — тот, что
// честно различает «связь оборвалась». То есть сервер ОТВЕТИЛ, а человек читал «нет связи».
//
// Здесь правило проверяется настоящим вызовом: подставляется `Response` с телом `null` — и
// видно, что владелец отвечает «тела нет», а не падением.
{
  /** Ответ с указанным телом — как его пришлёт наш сервер или промежуточный узел. */
  const withBody = (raw) =>
    new Response(raw, { headers: { "content-type": "application/json" } });

  // 1. Тело `null` — валидный JSON, но объектом не является: тела нет.
  {
    const body = await readAnswerBody(withBody("null"));
    eq(body, null, "ответ null: тела нет — а не падение");
  }

  // 2. Тело не JSON (страница ошибки промежуточного узла) — тела нет.
  {
    const body = await readAnswerBody(withBody("<html>502</html>"));
    eq(body, null, "ответ не JSON: тела нет — а не падение");
  }

  // 3. Пустое тело — тела нет.
  {
    const body = await readAnswerBody(withBody(""));
    eq(body, null, "пустой ответ: тела нет — а не падение");
  }

  // 4. Объект — поля на месте.
  {
    const body = await readAnswerBody(withBody(JSON.stringify({ count: 1, throttled: true })));
    eq(body?.count, 1, "ответ-объект: поле читается");
    eq(body?.throttled, true, "ответ-объект: второе поле читается");
  }

  // 5. Массив — тело БЕЗ ПОЛЕЙ: именованные чтения дают `undefined`, как у пустого объекта.
  //    Раньше здесь был массив, и `body.hits` у него давал `undefined` — то же самое.
  {
    const body = await readAnswerBody(withBody(JSON.stringify([1, 2, 3])));
    eq(body?.hits, undefined, "ответ-массив: именованное поле не читается, но и не падает");
  }

  // 6. Причина отказа — строка в поле `error`, и только строка.
  {
    eq(errorText({ error: "Слишком часто" }), "Слишком часто", "причина отказа: читается");
    eq(errorText({}), null, "причина отказа: её нет — null, а не «undefined»");
    eq(errorText(null), null, "причина отказа: тела нет — null");
    eq(errorText({ error: 42 }), null, "причина отказа: не строка — null, а не число");
  }
}

// ── ПОДСКАЗКИ: ОТВЕТ — ПО ТЕКУЩЕМУ ТЕКСТУ (регрессия) ───────────────────────────────────
//
// ⚠️ Это третий главный сценарий. Правило «показанные подсказки относятся к тому тексту,
// который сейчас в поле» (`lib/suggest-client.ts`) проверяется настоящим вызовом:
// подставляется отправитель, ответ которого можно отдать в любой момент, — и видно, что
// ответ по ПРЕЖНЕМУ тексту на экран не попадает.
//
// На старой реализации (правило было написано дважды, в компонентах подсказок) прежний
// запрос отменялся НЕ СРАЗУ, а перед следующим: `abort` стоял внутри таймера нового
// запроса, то есть через 180 мс после новой буквы. В это окно на экране висели подсказки
// ПРОШЛОГО текста, хотя поле уже показывало новый: человек печатал «Ленина», а список
// показывал то, что нашлось на «Ле», — и выбирал адрес, которого не писал.
//
// И второе: обрыв связи глотался молча (`catch {}` без параметра) — на экране оставалось
// то же самое, старые подсказки, без единого слова. Тишина читалась как «ничего не
// нашлось», и человек ждал подсказок, которых не будет.
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Отправитель с ручным ответом: ответить можно в любой момент. */
  function manual() {
    const calls = [];
    const send = (query, signal) => {
      let reply;
      const promise = new Promise((r) => {
        reply = r;
      });
      const call = {
        query,
        signal,
        aborted: false,
        reply: (hits) => reply({ hits, trouble: null }),
      };
      signal.addEventListener("abort", () => {
        call.aborted = true;
      });
      calls.push(call);
      return promise;
    };
    return { send, calls };
  }

  // 1. Ответ по ПРЕЖНЕМУ тексту на экран не попадает, ответ по текущему — попадает.
  {
    const m = manual();
    const seen = [];
    const runner = createSuggestRunner(m.send, (s) => seen.push(s), {
      debounceMs: 1,
      trouble: "Поиск сейчас недоступен — попробуйте ещё раз.",
    });
    runner.ask("Лен");
    // Ждём СОБЫТИЯ («запрос ушёл»), а не миллисекунд: пауза внутри отправителя — таймер, а
    // таймер на загруженной машине опаздывает (см. `until`).
    await until(() => m.calls.length >= 1);
    eq(m.calls.length, 1, "первый запрос ушёл");
    runner.ask("Ленина");
    await until(() => m.calls.length >= 2);
    eq(m.calls.length, 2, "второй запрос ушёл");
    // Отвечаем ПРЕЖДНИМ: его ответ на экране появиться не должен.
    m.calls[0].reply(["Ленина, 1"]);
    // Разбор ответа — микрозадача, а не таймер: микрозадачи выполняются ДО таймеров, поэтому
    // короткое ожидание здесь гарантированно переживает разбор ответа.
    await sleep(20);
    eq(seen.length, 0, "ответ по прошлому тексту не применён");
    m.calls[1].reply(["Ленина, 12"]);
    await sleep(20);
    eq(seen.length, 1, "ответ по текущему тексту применён");
    eq(seen[0].query, "Ленина", "применённый ответ — по текущему тексту");
    eq(
      JSON.stringify(seen[0].hits),
      JSON.stringify(["Ленина, 12"]),
      "показаны подсказки текущего запроса",
    );
  }

  // 2. Прежний запрос отменяется СРАЗУ, а не перед следующим: иначе между новой буквой и
  //    следующим запросом на экране висят подсказки прошлого текста.
  {
    const m = manual();
    const runner = createSuggestRunner(m.send, () => {}, { debounceMs: 50 });
    runner.ask("Лен");
    // Пауза отправителя — 50 мс; ждём события («запрос ушёл»), а не часов.
    await until(() => m.calls.length >= 1);
    eq(m.calls[0].aborted, false, "прежний запрос жив, пока текст не сменился");
    runner.ask("Ленина");
    eq(m.calls[0].aborted, true, "прежний запрос отменён сразу, а не перед следующим");
    eq(m.calls.length, 1, "новый запрос ещё не ушёл — отмена не ждёт его");
  }

  // 3. Обрыв связи — ответ словами, а не тишина.
  {
    const seen = [];
    const runner = createSuggestRunner(
      async () => {
        throw new TypeError("Failed to fetch");
      },
      (s) => seen.push(s),
      { debounceMs: 1, trouble: "Поиск сейчас недоступен — попробуйте ещё раз." },
    );
    runner.ask("Лен");
    await until(() => seen.length >= 1);
    eq(seen.length, 1, "обрыв связи — ответ, а не тишина");
    eq(
      seen[0].trouble,
      "Поиск сейчас недоступен — попробуйте ещё раз.",
      "обрыв связи назван словами",
    );
    eq(seen[0].hits.length, 0, "обрыв связи — подсказок нет");
  }

  // 4. Отмена гасит ответ: компонент ушёл со страницы — ответа на экране не будет.
  {
    const m = manual();
    const seen = [];
    const runner = createSuggestRunner(m.send, (s) => seen.push(s), { debounceMs: 1 });
    runner.ask("Лен");
    await until(() => m.calls.length >= 1);
    runner.cancel();
    m.calls[0].reply(["Ленина, 1"]);
    await sleep(20);
    eq(seen.length, 0, "отменённый запрос не применяется");
  }

  // 5. Запрос не трогает состояние до ответа: каскадного рендера нет, а «ничего не
  //    нашлось» не показывается, пока сервер не ответил.
  {
    const m = manual();
    const seen = [];
    const runner = createSuggestRunner(m.send, (s) => seen.push(s), { debounceMs: 1 });
    runner.ask("Лен");
    eq(seen.length, 0, "до ответа состояние не меняется");
    // Запрос должен уйти — иначе утверждение выше ни о чём не говорило бы.
    await until(() => m.calls.length >= 1);
  }

  // 6. Слова отказа сервера доезжают: механизм один, слова — у потребителя.
  {
    const seen = [];
    const runner = createSuggestRunner(
      async () => ({ hits: [], trouble: "Подсказки сейчас недоступны" }),
      (s) => seen.push(s),
      { debounceMs: 1 },
    );
    runner.ask("Стрела");
    await until(() => seen.length >= 1);
    eq(seen.length, 1, "отказ сервера — ответ");
    eq(seen[0].trouble, "Подсказки сейчас недоступны", "слова отказа доехали");
  }

  // 7. Пауза перед запросом — одно число на продукт: и адреса, и организации спрашивают
  //    одинаково.
  eq(SUGGEST_DEBOUNCE_MS, 180, "пауза перед запросом подсказок — одно число");
}

// ── карма: ИТОГ на карточке — серверный ─────────────────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Итог кармы («сколько плюсов и сколько минусов») знает только
// сервер: он один считает строки `crowd.karma`. Виджет прежде считал итог САМ — по памяти о
// своём голосе в `localStorage`, — и стоило этой памяти разойтись с базой (обрыв связи в
// момент голосования: запрос дошёл, ответ нет; либо недоступное хранилище), на карточке
// оставался «+1», которого в базе нет, и оставался навсегда.
//
// На старой реализации (итог считает виджет) эти сценарии красные: ответ сервера не
// содержит итога, и «серверный» счёт на карточке взять неоткуда.
//
// Разбор — `lib/karma-client.ts`.
{
  // 1. Отклик на нажатие — мгновенный и оптимистичный: жест не ждёт сеть.
  const start = { tally: { up: 3, down: 1 }, mine: 0 };
  const plus = pressVote(start, 1);
  eq(plus.tally.up, 4, "нажатие «+» при отсутствии голоса — плюс один");
  eq(plus.tally.down, 1, "счётчик «−» при этом не тронут");
  eq(plus.mine, 1, "свой голос после нажатия — плюс");

  // 2. Повтор того же знака — ОТЗЫВ голоса, а не второй голос.
  const again = pressVote(plus, 1);
  eq(again.tally.up, 3, "повтор того же знака — голос отзывается");
  eq(again.tally.down, 1, "счётчик «−» не тронут");
  eq(again.mine, 0, "после отзыва своего голоса нет");

  // 3. Смена знака — голос переносится, а не добавляется.
  const swapped = pressVote(plus, -1);
  eq(swapped.tally.up, 3, "смена знака: «+» минус один");
  eq(swapped.tally.down, 2, "смена знака: «−» плюс один");
  eq(swapped.mine, -1, "свой голос после смены — минус");

  // 4. РЕГРЕССИЯ: итог на карточке — серверный, а не тот, что насчитал клиент.
  //
  //   Клиент насчитал «+4 −1» (нажатие «+» при трёх плюсах), а сервер ответил «+3 −2» —
  //   потому что в базе голос человека был «−1» (обрыв связи при прошлом голосовании, либо
  //   недоступное хранилище), и сервер перевёл его в «+1». Старый виджет показал бы свой
  //   счёт и оставил бы на карточке «+1», которого в базе нет.
  const answer = readKarmaAnswer({ state: 1, up: 3, down: 2 });
  eq(answer !== null, true, "ответ сервера разобран");
  eq(answer?.tally.up, 3, "итог на карточке — серверный, а не клиентский");
  eq(answer?.tally.down, 2, "и второй счётчик тоже серверный");
  eq(answer?.mine, 1, "свой голос — по ответу сервера");

  // 5. Ответа о карме нет — итог не выдумывается: виджет своего мнения не меняет.
  eq(readKarmaAnswer({ state: 1 }), null, "ответ без итога — не ответ о карме");
  eq(readKarmaAnswer({ up: 3, down: 2 }), null, "ответ без состояния голоса — не ответ о карме");
  eq(readKarmaAnswer(null), null, "пустой ответ — не ответ о карме");
  eq(readKarmaAnswer("не json"), null, "не-объект — не ответ о карме");
}

// ── номер как цифры: что уходит в ссылку «позвонить» ──────────────────────────────────
//
// ⚠️ Что здесь проверяется. Правило `phoneDigits` — «только цифры и ВЕДУЩИЙ плюс» —
// было написано в коде наоборот: выбрасывалось всё, КРОМЕ цифр и плюса, то есть плюс
// оставался в любом месте номера. Отсюда — номер, который не набирается:
//
//   • «8+912 000-00-00» → «8+9120000000» → ссылка `tel:8+9120000000`;
//   • «++7 912 …»       → «++79120000000» → ссылка `tel:++79120000000`;
//   • «+»               → «+»            → ссылка `tel:+`.
//
// Это не «другой вид номера» — это ссылка, по которой невозможно дозвониться: человек
// нажимает «Позвонить» и слышит «неверный номер», которого не было. То же самое уходило
// доверенному контакту в поездке: номер для связи сохранялся и показывался в таком виде.
//
// ⚠️ Проверка — НАСТОЯЩИМИ функциями, а не разбором исходника: правило может быть
// переписано так, что текст правила и поведение разойдутся, — и гейт обязан ловить
// именно поведение.
//
// ⚠️ И проверить надо ещё и то, что НЕ изменилось: обычные номера обязаны и дальше
// уходить в ссылку ровно так же, как раньше.
{
  // 1. Обычные номера — без изменений.
  eq(phoneDigits("+7 912 000-00-00"), "+79120000000", "номер с плюсом: ведущий плюс сохранён");
  eq(phoneDigits("8 (912) 000-00-00"), "89120000000", "номер без плюса: цифры как набраны");
  eq(phoneDigits("2-22-22"), "22222", "короткий местный: только цифры");
  eq(phoneDigits("+7 912 000-00-00"), phoneDigits(" +7 912 000-00-00 "), "края не влияют на номер");

  // 2. Плюс в середине и повторный плюс — выбрасываются: номер набрать можно только
  //    с плюсом В САМОМ НАЧАЛЕ, а всё остальное — мусор.
  eq(phoneDigits("8+9120000000"), "89120000000", "плюс в середине — не номер, а мусор: выброшен");
  eq(phoneDigits("++79120000000"), "+79120000000", "повторный плюс: остался один ведущий");

  // 3. Плюс без цифр — не номер вовсе: в ссылку ему нельзя.
  eq(phoneDigits("+"), "", "плюс без цифр — пусто, а не «+»");
  eq(phoneDigits("по договору"), "", "не номер — пусто");

  // 4. Ссылка «позвонить» — то, по чему человек звонит.
  eq(telHref("+7 912 000-00-00"), "tel:+79120000000", "ссылка «позвонить»: как набрано");
  eq(telHref("8 (912) 000-00-00"), "tel:89120000000", "ссылка «позвонить»: без плюса");
  eq(telHref("8+9120000000"), "tel:89120000000", "ссылка «позвонить»: мусор внутри выброшен");

  // 5. Поле карточки БЕЗ цифр — не номер, и ссылки «позвонить» у него нет.
  //
  //    ⚠️ Что здесь. Ссылка строилась ВСЕГДА, и поле вроде «по договору» получало `tel:`
  //    без номера — ссылку в пустоту, набирать нечего. А по нажатию на неё клиент писал
  //    отметку о звонке (`crowd.signal`) и спрашивал «дозвонились?». То есть карточка без
  //    набираемого номера собирала звонки в агрегате, а «не ответили» по такому полю
  //    могло выбить её из «быстрого набора» (`lib/hot-numbers.ts`, `excluded`).
  //
  //    Теперь владелец правила отказывает САМ: `null` — «звонить некуда», и потребитель
  //    не может построить ссылку мимо признака «поле — это номер» (`isRealPhone`).
  eq(telHref("по договору"), null, "поле без цифр: ссылки «позвонить» нет");
  eq(telHref("уточняйте"), null, "поле-подпись: ссылки «позвонить» нет");
  eq(telHref(""), null, "пустое поле: ссылки «позвонить» нет");
  eq(telHref("2-22-22"), "tel:22222", "короткий местный: ссылка есть — цифры есть");

  // 6. Счёт цифр — правило ОТДЕЛЬНОЕ от ссылки: ведущий плюс в нём не считается.
  eq(phoneDigitCount("+7 912 000-00-00"), 11, "счёт цифр: плюс — не цифра");
  eq(phoneDigitCount("89120000000"), 11, "счёт цифр: цифры посчитаны");
  eq(phoneDigitCount("2-22-22"), 5, "счёт цифр: разделители не считаются");
  eq(phoneDigitCount("по договору"), 0, "счёт цифр: у не-номера цифр нет");

  // 7. Цифры текста — основа, из которой построены и ссылка, и счёт.
  eq(digitsOnly("+7 (912) 000-00-00"), "79120000000", "цифры текста: без знаков и разделителей");
  eq(digitsOnly("8912 000"), "8912000", "цифры текста: пробелы выброшены");

  // 8. «Записана ли строка как НОМЕР» — правило ОТДЕЛЬНОЕ от «есть ли в строке цифры».
  //
  //    ⚠️ Что здесь и почему это регрессия, а не описание. Проверка «номер ли это» была
  //    написана как «есть цифры И цифр не меньше N» — то есть отвечала на вопрос «есть ли в
  //    строке цифры», а спрашивали-то «это номер». И в поле номера проходило всё, в чём
  //    нашлось пять цифр: «цена 150 - 200», «тел 8912000 вожу газель». Такая строка
  //    попадала в очередь правок справочника, а оттуда — в карточку КАК НОМЕР, и из поля
  //    «телефон» строилась ссылка «позвонить» на `tel:150200`. То же — с телефоном для
  //    обратного звонка: клиент писал «тел 8912000 вожу газель», и в кабинете бизнеса это
  //    было ссылкой `tel:8912000` на фразу.
  eq(isPhoneShaped("+7 912 000-00-00"), true, "форма номера: обычный номер — номер");
  eq(isPhoneShaped("8 (912) 000-00-00"), true, "форма номера: скобки и пробелы — номер");
  eq(isPhoneShaped("2-11-11"), true, "форма номера: короткий местный — номер");
  eq(isPhoneShaped("89120000000"), true, "форма номера: одни цифры — номер");
  eq(isPhoneShaped("цена 150 - 200"), false, "форма номера: цена — не номер");
  eq(isPhoneShaped("тел 8912000 вожу газель"), false, "форма номера: фраза с цифрами — не номер");
  eq(isPhoneShaped("по договору"), false, "форма номера: подпись — не номер");
  eq(isPhoneShaped("8+9120000000"), false, "форма номера: плюс в середине — не номер");
  eq(isPhoneShaped("++79120000000"), false, "форма номера: повторный плюс — не номер");
  eq(isPhoneShaped("+"), false, "форма номера: плюс без цифр — не номер");
  eq(isPhoneShaped(""), false, "форма номера: пусто — не номер");
  eq(isPhoneShaped("   "), false, "форма номера: одни пробелы — не номер");
  // Форма и «есть цифры» — РАЗНЫЕ вопросы: у подписи цифр нет (значит, не номер), а у фразы
  // «тел 8912000» цифры есть — и она всё равно не номер.
  eq(isRealPhone("тел 8912000"), true, "признак «поле с цифрами» — цифры нашлись");
  eq(isPhoneShaped("тел 8912000"), false, "а номером фраза с цифрами всё равно не является");

  // 9. Пороги «сколько цифр в номере» — у владельца (`lib/phone-key.ts`), и числа прежние.
  //
  //    ⚠️ Числа разные УМЕРЕННО: пять цифр в очереди правок (столько нужно местному
  //    номеру, чтобы его можно было опубликовать), шесть в вызове с адресом и шесть в
  //    фильтре комментариев (чтобы не ловить цены с разделителем тысяч). Свести их к одному —
  //    изменение правила продукта, а это решение владельца (`docs/PENDING_FOLLOWUPS.md`).
  //    Зафиксировано здесь намеренно: смена порога — вместе с этим гейтом.
  eq(MIN_DIGITS_PUBLISH, 5, "порог: номер для справочника — пять цифр");
  eq(MIN_DIGITS_CALLBACK, 6, "порог: телефон для обратного звонка — шесть цифр");
  eq(MIN_DIGITS_COMMENT, 6, "порог: фильтр телефонов в комментарии — шесть цифр");
}

// ── ОПРОС СТРАНИЦЫ: ОДИН ЗАПРОС ЗА РАЗ (регрессия) ────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Правило «страница не запускает второй запрос, пока не пришёл
// ответ на первый» было написано в двух компонентах поездки (`components/TripView.tsx` —
// опрос вида поездки, `components/ShareTripPanel.tsx` — опрос переписки) и НЕ ДЕРЖАЛОСЬ
// НИ В ОДНОМ: запросы шли по расписанию (`setInterval` звал загрузку, не дожидаясь
// предыдущей) и накладывались друг на друга.
//
// Три беды, все от одного корня:
//
//   • СЧЁТЧИК ОТКРЫТИЙ ССЫЛКИ считал одно открытие дважды. Сервер считает открытие по метке
//     «это опрос, а не открытие» (`poll`, `lib/track-share.ts`), а клиент вычислял эту метку
//     ПО ОТВЕТУ: отметка ставилась только после `await` ответа. Второй запрос, ушедший до
//     ответа первого, видел «ещё не открыто» — и сервер засчитывал одно открытие дважды.
//     Пассажир видел «открывали 2 раз» от одного человека, открывшего ссылку один раз.
//
//   • ПОЗДНИЙ ОТВЕТ ЗАТИРАЛ СВЕЖИЙ. Ответы приходят не по порядку: медленный запрос, ушедший
//     раньше, возвращался позже быстрого и перезаписывал его результат. Вид поездки
//     откатывался НАЗАД («поездка идёт» после «маршрут раскрыт»), а в переписке только что
//     отправленное сообщение исчезало с экрана.
//
//   • ОПРОС КОПИЛСЯ. На медленной сети запросы шли поверх друг друга, а потолок на ссылку
//     («30 просмотров в минуту») общий с открытием.
//
// ⚠️ Проверка — НАСТОЯЩИМ `createPoller`, а не разбором исходника: правило может быть
// переписано так, что текст правила и поведение разойдутся, — и гейт обязан ловить именно
// поведение.
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1. Один запрос за раз: второй не начинается, пока первый не кончился.
  {
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    // Сколько запросов ушло к моменту, когда ПЕРВЫЙ закончился. Это и есть проверка
    // «второй не начался поверх первого»: пока первый идёт, лишнего запроса быть не
    // должно — и на момент его конца тоже.
    let callsAtFirstFinish = null;
    const p = createPoller(async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(40);
      inFlight -= 1;
      if (callsAtFirstFinish === null) callsAtFirstFinish = calls;
    }, 1000);
    p.start();
    // Ждём СОБЫТИЯ («первый запрос ушёл»), а не 10 мс: таймер на загруженной машине
    // опаздывает, и «0 запросов» означало бы «ещё не началось», а не «не начался».
    await until(() => calls >= 1);
    eq(calls, 1, "опрос: первый запрос ушёл");
    // Две просьбы перечитать во время запроса: повтор должен быть ОДИН.
    p.reload();
    p.reload();
    await until(() => callsAtFirstFinish !== null);
    eq(callsAtFirstFinish, 1, "опрос: второй запрос не начался поверх первого");
    eq(maxInFlight, 1, "опрос: одновременно идёт ровно один запрос");
    // Повтор после первого — ОДИН, а не два. Ждём, пока он уйдёт, и даём запас: лишний
    // повтор начался бы сразу, без ожидания, — а пауза «не короче» задержать не может.
    await until(() => calls >= 2);
    await sleep(120);
    eq(calls, 2, "опрос: повтор состоялся после первого — один, а не два");
    p.stop();
  }

  // 2. Поздний ответ не затирает свежий: применён последний по порядку запросов.
  //
  //    Модель ровно та, что в странице поездки: ПЕРВЫЙ запрос медленный, второй — быстрый.
  //    На старой реализации (запросы поверх друг друга) быстрый ответ применялся первым, а
  //    медленный — вторым, и на экране оставался СТАРЫЙ снимок.
  {
    let next = 0;
    let state = null;
    let started = 0;
    let finished = 0;
    const p = createPoller(async () => {
      const n = next;
      next += 1;
      started += 1;
      await sleep(n === 0 ? 60 : 5);
      state = { n };
      finished += 1;
    }, 1000);
    p.start();
    // Ждём, пока первый запрос действительно УШЁЛ: иначе `reload()` пришёлся бы на
    // «ещё не началось», и сценарий проверял бы не то.
    await until(() => started >= 1);
    p.reload();
    // Ждём ОБОИХ ответов: пока пришёл только первый, снимок ещё не перезаписан, и чтение
    // его было бы чтением момента, а не результата.
    await until(() => finished >= 2);
    eq(state && state.n, 1, "поздний ответ не затёр свежий: применён последний по порядку");
    p.stop();
  }

  // 3. Счётчик открытий: одно открытие — одно.
  //
  //    Метка «это опрос» снимается в момент ОТПРАВКИ, а отметка «открытие засчитано» — по
  //    ответу. Пока ответа нет, следующий запрос обязан уйти как ещё одно открытие. На старой
  //    реализации второй запрос уходил, не дождавшись ответа первого, — и сервер засчитывал
  //    одно открытие дважды.
  {
    const polls = [];
    let opened = false;
    const p = createPoller(async () => {
      polls.push(opened);
      await sleep(10);
      opened = true;
    }, 5);
    p.start();
    // Ждём ВТОРОГО запроса — события, а не 40 мс. На загруженной машине второй запрос
    // просто не успевал уйти за отведённое время, и «не успел» читалось как «опрос не
    // помечен» (наблюдалось на этой машине: «получено undefined»).
    await until(() => polls.length >= 2);
    eq(polls[0], false, "счётчик открытий: первый запрос — открытие");
    eq(polls[1], true, "счётчик открытий: второй запрос — опрос, а не ещё одно открытие");
    p.stop();
  }

  // 4. Опрос не копится: на медленной сети запросов не больше, чем успевает уйти.
  {
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const p = createPoller(async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(30);
      inFlight -= 1;
    }, 5);
    p.start();
    // Пауза НЕ короче 200 мс: таймер опаздывает только ВПОЛЬЗУ, а утверждение «запросов не
    // больше 8» от задержки только выигрывает — их станет МЕНЬШЕ, а не больше.
    await sleep(200);
    p.stop();
    eq(maxInFlight, 1, "опрос не копится: одновременно идёт ровно один запрос");
    eq(calls <= 8, true, `опрос не копится: запросов ${calls} за 200 мс (интервал 5 мс, ответ 30 мс)`);
  }

  // 5. Одна неудачная итерация не убивает опрос — и ошибка не проглатывается молча.
  {
    let calls = 0;
    const errors = [];
    const p = createPoller(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("обрыв связи");
      },
      5,
      (e) => errors.push(e),
    );
    p.start();
    // Ждём и ошибки, и следующей итерации — события, а не 40 мс.
    await until(() => errors.length >= 1 && calls >= 2);
    p.stop();
    eq(errors.length, 1, "ошибка итерации названа, а не проглочена молча");
    eq(calls >= 2, true, "одна неудачная итерация не убила опрос");
  }

  // 6. Остановленный опрос больше не ходит.
  {
    let calls = 0;
    const p = createPoller(async () => {
      calls += 1;
    }, 5);
    p.start();
    // Ждём, пока запрос хоть раз ушёл: иначе «остановился» означало бы «не начался».
    await until(() => calls >= 1);
    p.stop();
    const seen = calls;
    await sleep(30);
    eq(calls, seen, "остановленный опрос больше не ходит");
  }
}

// ── ВЫЗОВ С АДРЕСОМ: ЧТО ЧЕЛОВЕК ВИДИТ В ПОЛЕ — ТО И УХОДИТ В ЗАПРОС ─────────────────────
//
// ⚠️ Что здесь проверяется. Правило «какой адрес и какие координаты уедут в вызов» —
// владелец `lib/address-pick.ts` (чистый модуль: ни React, ни сети, ни базы), и оно
// проверяется НАСТОЯЩИМИ функциями.
//
// ⚠️ Что было (промт КАРМАНА #1157). Правило жило прямо в компоненте
// (`components/EntryActions.tsx`) и было записано ТРИ раза в трёх видах:
//
//   address: hit?.label ?? data.address,
//   lat: hit?.lat ?? null,
//   lng: hit?.lon ?? null,
//
// то есть подпись подсказки была важнее написанного человеком. Стоило исправить адрес после
// выбора — и в запрос уходило ПРЕЖНЕЕ значение: бизнес получал адрес, которого человек не
// выбирал и не видел в отправленном, а `lat`/`lng` описывали ту точку, что была выбрана ДО
// правки.
//
// На старом правиле (подпись важнее написанного) сценарий 2 КРАСНЫЙ: адрес уезжает прежний,
// а координаты прежней точки едут вместе с ним.
{
  const PICK = { label: "Ленина, 12", lat: 56.512, lon: 50.703 };

  // 1. Выбрал подсказку — едет подпись и её координаты: обычный путь, он не изменился.
  {
    const to = addressToSend(PICK, PICK.label);
    eq(to.address, "Ленина, 12", "выбранный адрес уезжает в запрос");
    eq(to.lat, 56.512, "координаты выбранной точки едут вместе с адресом");
    eq(to.lng, 50.703, "долгота выбранной точки едет вместе с адресом");
  }

  // 2. Исправил адрес после выбора — едет НАПИСАННОЕ, а координаты прежней точки НЕ едут:
  //    они описывают другой адрес, и бизнес увидел бы на карте не то, что человек отдал.
  {
    const to = addressToSend(PICK, "Ленина, 14");
    eq(to.address, "Ленина, 14", "после правки поля уезжает написанное, а не прежняя подсказка");
    eq(to.lat, null, "координаты прежней точки не уезжают вместе с исправленным адресом");
    eq(to.lng, null, "долгота прежней точки не уезжает вместе с исправленным адресом");
  }

  // 3. Вписал адрес руками, подсказку не выбирал — едет написанное, координат нет.
  {
    const to = addressToSend(null, "Советская, 5");
    eq(to.address, "Советская, 5", "вписанный руками адрес уезжает в запрос");
    eq(to.lat, null, "без выбора подсказки координат нет");
    eq(to.lng, null, "без выбора подсказки долготы нет");
  }

  // 4. Края обрезаны: пробелы вокруг адреса не мешают паре «подпись ↔ поле» — человек мог
  //    дописать пробел, и адрес от этого не меняется.
  {
    const to = addressToSend(PICK, "  Ленина, 12  ");
    eq(to.address, "Ленина, 12", "края адреса обрезаны");
    eq(to.lat, 56.512, "пробелы по краям не мешают узнать выбранную точку");
  }

  // 5. Пустое поле — адрес пустой (сервер скажет «Нужен адрес.»), координат нет.
  {
    const to = addressToSend(null, "   ");
    eq(to.address, "", "пустое поле — пустой адрес");
    eq(to.lat, null, "пустое поле — без координат");
  }

  // 6. Выбрал, исправил, выбрал тот же адрес снова — точка та же, координаты вернулись:
  //    адрес снова тот, который описывают координаты.
  {
    const to = addressToSend(PICK, "Ленина, 12");
    eq(to.address, "Ленина, 12", "тот же адрес после правки и нового выбора");
    eq(to.lat, 56.512, "тот же адрес — те же координаты");
  }
}

// ── ОТВЕТ СЕРВЕРА: ФОРМА ОДНА, И ЧИТАЕТСЯ ПРАВИЛОМ ВЛАДЕЛЬЦА ─────────────────────────────
//
// ⚠️ Что здесь проверяется. Форма ответа `/api/track` — одна (`TrackAnswer`,
// `lib/track-answer.ts`), и она у того, кто ответ строит. Правила её чтения — там же.
//
// ⚠️ Чем это грозило (промт КАРМАНА #1288). Формы не было нигде: роут собирал тела по
// памяти (`NextResponse.json({…})` — а `json()` принимает `any`, то есть TypeScript эти
// тела НЕ проверял), а браузер читал поля по ИМЕНАМ и без формы:
//
//   tripId: Number(r.tripId),
//   writeToken: String(r.writeToken),
//   shares: r.shares as ShareInfo[],
//   messages: r.messages as ChatMessage[],
//
// `Number(undefined)` — это `NaN`, а `String(undefined)` — строка «undefined». То есть
// ответ сервера без `tripId` давал поездку с номером `NaN` и токеном «undefined»:
//
//   • точки уходили с негодным номером — сервер отвергал пачку целиком, а клиент считает
//     отказ 4xx ПОСТОЯННЫМ (`isPermanentFailure`), то есть точки не уйдут никогда;
//   • закрыть поездку было нечем — закрытие уходило с тем же номером и тем же отказом;
//   • а через шесть часов регламент закрывал поездку как `abandoned` — то есть РАСКРЫВАЛ
//     маршрут доверенному контакту (`docs/SHARING.md`).
//
// Человек нажал «начать поездку» — и получил поездку, которую нельзя ни наполнить, ни
// закрыть, а через полдня её маршрут раскрыли постороннему.
//
// Проверяется ровно то свойство, ради которого всё и затевалось: поездка начинается ТОЛЬКО
// тогда, когда сервер назвал и номер, и токен, — и ни при каком негодном ответе.
{
  // 1. Ручка поездки: сервер назвал — ручка есть.
  {
    const h = readTripHandle({ tripId: 42, writeToken: "t" });
    eq(h !== null, true, "ответ назвал поездку — ручка есть");
    eq(h && h.tripId, 42, "номер поездки взят из ответа");
    eq(h && h.writeToken, "t", "токен записи взят из ответа");
  }

  // 2. Ответа нет — поездки нет. И тела без тела, и тела без полей — одно и то же.
  {
    eq(readTripHandle(null), null, "ответа нет — поездки нет");
    eq(readTripHandle({}), null, "ответ без полей — поездки нет");
  }

  // 3. Негодное значение — поездки нет. Именно это и ломало поездку.
  {
    eq(readTripHandle({ writeToken: "t" }), null, "ответ без номера поездки — поездки нет");
    eq(readTripHandle({ tripId: 42 }), null, "ответ без токена записи — поездки нет");
    eq(readTripHandle({ tripId: 42, writeToken: "" }), null, "пустой токен записи — поездки нет");
    eq(readTripHandle({ tripId: 42, writeToken: null }), null, "токен не строка — поездки нет");
    eq(readTripHandle({ tripId: 42, writeToken: 7 }), null, "токен не строка — поездки нет");
    eq(readTripHandle({ tripId: NaN, writeToken: "t" }), null, "номер NaN — поездки нет");
    eq(readTripHandle({ tripId: 0, writeToken: "t" }), null, "нулевой номер — поездки нет");
    eq(readTripHandle({ tripId: "42", writeToken: "t" }), null, "номер строкой — поездки нет");
    // Старое чтение давало `NaN` и «undefined» — и поездка с ними не работала.
    eq(Number.isNaN(Number({}.tripId)), true, "старое чтение давало NaN — и такая поездка не работала");
  }

  // 4. Список ссылок: мусор не роняет экран и не съедает хорошие строки.
  {
    eq(readShares(null).length, 0, "ответа нет — ссылок нет");
    eq(readShares({}).length, 0, "ответ без полей — ссылок нет");
    eq(readShares({ shares: "не массив" }).length, 0, "ответ без списка — ссылок нет");
    eq(readShares({ shares: [{ id: 1 }, null, { label: "без номера" }] }).length, 1,
      "одна негодная строка списка отброшена, хорошие остались");
    eq(readShares({ shares: [{ id: 1 }, { id: 2 }] }).length, 2, "годный список ссылок прочитан целиком");
  }

  // 5. Переписка: тот же довод — мусор не роняет экран записи.
  {
    eq(readMessages(null).length, 0, "ответа нет — переписки нет");
    eq(readMessages({ messages: "не массив" }).length, 0, "ответ без переписки — переписки нет");
    eq(readMessages({ messages: [{ seq: 1, text: "я еду", at: "2026-12-05T00:00:00Z" }, null] }).length, 1,
      "одна негодная строка переписки отброшена, хорошие остались");
  }

  // 6. Выданная ссылка: путь обязателен — ссылка без пути не открывается.
  {
    eq(readShare(null), null, "ответа нет — ссылки нет");
    eq(readShare({}), null, "ответ без ссылки — ссылки нет");
    eq(readShare({ share: { id: 1, path: null, label: null } }), null, "ссылка без пути — ссылки нет");
    eq(readShare({ share: { id: 1, path: "", label: null } }), null, "ссылка с пустым путём — ссылки нет");
    const s = readShare({ share: { id: 1, path: "/t/abc#def", label: "маме" } });
    eq(s !== null, true, "выданная ссылка прочитана");
    eq(s && s.path, "/t/abc#def", "путь ссылки взят из ответа");
  }
}

// ── ПРИЧИНА ОТКАЗА ПОЕЗДКИ: СЛОВА И КОД — ПО ОДНОМУ ВЛАДЕЛЬЦУ ──────────────────────────────
//
// ⚠️ Что здесь. Правило «почему отказали» у поездки было написано в ТРЁХ местах: роут
// просмотра клал в тело отказа МАШИННЫЕ коды, браузер выводил причину из кода ответа и
// подставлял свои слова, а «Поездка не найдена.» было написано в роуте `/api/track` восемь
// раз. Теперь у каждого пути свой владелец, и проверяется поведением:
//
//   1. «поездки нет» и «не тот ключ» НЕРАЗЛИЧИМЫ — слова и код одни и те же: иначе ссылку
//      можно перебрать перебором (M0.A §6.3). Это тот довод, ради которого коды когда-то и
//      клали в тело: он сохранён, но выражен словами;
//   2. «в ссылке нет ключа» — отдельная причина, и она НЕ различает «поездки есть/нет»;
//   3. отозванная ссылка — 410, и слово ОДНО на просмотр и переписку;
//   4. потолок запросов — 429;
//   5. человек читает именно то, что назвал сервер: браузер берёт слово из тела ответа
//      общим правилом (`errorText`), и без причины говорит свои слова — тоже у владельца;
//   6. «поездки нет» у действий пассажира и в переписке — то же слово и тот же код.
{
  // Ключ по форме (`parseVerifier`): 20–64 знака `A–Z a–z 0–9 _ -`.
  //
  // ⚠️ Значение НЕ пишется строкой: правило проверяет одно — прислал ли человек ключ, —
  // а строка из 32 случайных знаков выглядит как секрет и честно попадает в gitleaks
  // (`generic-api-key`). Собирается знаками подряд: форма настоящая, а «секрета» нет.
  const KEY = "k".repeat(32);

  // 1. «Поездки нет» и «не тот ключ» — одно и то же.
  const notFound = shareRefusalFor("not_found", KEY);
  const forbidden = shareRefusalFor("forbidden", KEY);
  eq(forbidden.text, notFound.text, "«не тот ключ» говорит то же, что «поездки нет»");
  eq(forbidden.status, notFound.status, "«не тот ключ» отвечает тем же кодом, что «поездки нет»");
  eq(notFound.status, 404, "поездки нет — 404");

  // 2. Ключа нет — отдельная причина, и она не различает «поездки есть/нет».
  const noKey = shareRefusalFor("not_found", null);
  eq(noKey.status, 404, "в ссылке нет ключа — тоже 404");
  eq(noKey.text !== notFound.text, true, "«в ссылке нет ключа» — слово отдельное, а не «поездки нет»");
  eq(shareRefusalFor("forbidden", null).text, noKey.text, "без ключа и с чужим ключом — слово одно");

  // 3. Отозвали — 410, и слово одно на просмотр и переписку.
  eq(shareRefusalFor("revoked", KEY).status, 410, "отозванная ссылка — 410");
  eq(shareRefusalFor("revoked", KEY).text, chatRefusal("revoked").text, "слово об отзыве одно на просмотр и переписку");
  eq(chatRefusal("revoked").status, 410, "и код ответа один");
  eq(chatRefusal("revoked").text, SHARE_REVOKED.text, "и это то самое слово, а не второе");

  // 4. Потолок запросов к ссылке.
  eq(shareRefusal("rate_limited").status, 429, "потолок запросов к ссылке — 429");

  // 5. Человек читает то, что назвал сервер.
  const named = shareRefusal("rate_limited");
  eq(errorText({ error: named.text }), named.text, "слово отказа доезжает до человека из тела ответа");
  eq(errorText({}), null, "сервер не назвал причину — причина не выдумывается");
  eq(SHARE_NO_REASON.length > 0, true, "свои слова браузера есть — и они у владельца");

  // 6. «Поездки нет» — одно слово на весь продукт: действия пассажира и переписка.
  eq(trackRefusal("trip_not_found").text, TRIP_NOT_FOUND.text, "действия пассажира говорят то же, что поездка");
  eq(trackRefusal("trip_not_found").status, 404, "и код ответа тот же");
  eq(chatRefusal("not_found").text, TRIP_NOT_FOUND.text, "переписка говорит то же, что поездка");
  eq(chatRefusal("not_found").status, 404, "и код ответа тот же");
}

// ── НОМЕРА КАРТОЧКИ: КЛЮЧИ И «ЕСТЬ ЛИ ТАКОЙ НОМЕР» — У ОДНОГО ВЛАДЕЛЬЦА ─────────────────────
//
// ⚠️ Что здесь проверяется. Правило «есть ли такой номер у карточки» — ОДНО, а написано
// было в ШЕСТИ местах:
//
//   • `lib/comments.ts` — свой набор ключей номеров карточки;
//   • `components/EntryComments.tsx` — свой список номеров для выбора «о чём» (свой фильтр
//     «поле — это номер» и свой дедуп);
//   • `components/SuggestForm.tsx` — «этот номер у неё уже есть»;
//   • `app/(app)/api/karma/route.ts` и `app/(app)/api/comment/route.ts` — ОДНИ И ТЕ ЖЕ слова
//     отказа и ОДИН И ТОТ ЖЕ код;
//   • `lib/entry-edits.ts` — «номер уже в карточке».
//
// ⚠️ Чем это было плохо. Одна причина жила в двух местах, и слова отказа — одинаковые —
// разъехались бы при первой правке молча: человек получил бы два разных ответа на один и
// тот же вопрос. А гейт `check:brain` о правиле не знал вовсе.
//
// ⚠️ Проверка — НАСТЯЩИМИ функциями владельца (`lib/entry-phones.ts`), а не разбором
// исходника: правило может быть переписано так, что текст правила и поведение разойдутся,
// — и гейт обязан ловить именно поведение.
//
// ⚠️ И проверить надо ещё и то, что НЕ изменилось: прежние ответы на прежние вопросы.
// Каждое ожидание ниже — это то, что отвечала ПРЕЖНЯЯ копия правила.
{
  // Карточка: два НАПИСАНИЯ одного номера и поле без цифр («по договору»).
  const card = [
    { number: "+7 912 000-00-00" },
    { number: "8 912 000-00-00" },
    { number: "по договору" },
  ];

  // 1. Список для выбора «о чём»: только настоящие номера, без повторов.
  const list = entryPhones(card);
  eq(list.length, 1, "в списке выбора — один номер: «по договору» не номер, а второй — тот же");
  eq(list[0]?.key, "+79120000000", "ключ номера — канонический (у владельца номера, `phoneKey`)");
  eq(list[0]?.phone, "8 912 000-00-00", "запись — последняя из встретившихся, порядок — первый");
  eq(entryPhones([]).length, 0, "карточка без полей — пустой список");
  eq(entryPhones(null).length, 0, "нет полей — пустой список, а не падение");

  // 2. Ключи полей карточки — ВСЕХ полей, включая поле без цифр.
  //
  // ⚠️ Ключ организации («») в наборе есть: правило «есть ли такой номер у карточки»
  // спрашивает про СОВПАДЕНИЕ КЛЮЧЕЙ, а не про то, номер ли это поле.
  const keys = cardPhoneKeys(card);
  eq(keys.length, 2, "ключей два: номер и ключ организации");
  eq(keys[0], "+79120000000", "ключ номера");
  eq(keys.includes(""), true, "поле без цифр даёт ключ организации");

  // 3. Номер посетителя против номеров карточки — прежние ответы на прежние вопросы.
  const org = cardPhoneOf("", card);
  eq(org.key, "", "номера нет — отзыв об организации целиком");
  eq(org.refusal, null, "номера нет — это не отказ");

  const spaces = cardPhoneOf("   ", card);
  eq(spaces.key, "", "номер из одних пробелов — тоже отзыв об организации целиком");
  eq(spaces.refusal, null, "пробельный номер — не отказ: прежде это решал сам роут кармы");

  const notPhone = cardPhoneOf("по договору", card);
  eq(notPhone.refusal?.status, 409, "поле без цифр — отказ с кодом 409");
  eq(notPhone.refusal?.text, "У этой карточки нет такого номера.", "и с прежними словами");

  const foreign = cardPhoneOf("+7 999 000-00-00", card);
  eq(foreign.refusal?.status, 409, "чужого номера у карточки нет — отказ с кодом 409");
  eq(foreign.refusal?.text, "У этой карточки нет такого номера.", "и с теми же словами");

  const own = cardPhoneOf("+7 912 000-00-00", card);
  eq(own.key, "+79120000000", "номер карточки — его ключ");
  eq(own.refusal, null, "номер карточки — не отказ");
  eq(cardPhoneOf("8 912 000-00-00", card).key, "+79120000000", "тот же номер другим написанием — тот же ключ");
  eq(cardPhoneOf("  +7 912 000-00-00  ", card).key, "+79120000000", "края не влияют на ключ");
  eq(own.raw, "+7 912 000-00-00", "номер сохраняется как прислан — в отзыве организации и в ключе");

  // 4. Подсказка формы предложения: «этот номер у неё уже есть».
  eq(isPhoneOnCard("+7 912 000-00-00", card), true, "номер карточки — у неё уже есть");
  eq(isPhoneOnCard("8 912 000-00-00", card), true, "тот же номер другим написанием — тоже");
  eq(isPhoneOnCard("+7 999 000-00-00", card), false, "чужого номера у неё нет");
  eq(isPhoneOnCard("", card), false, "пустая строка — не «номер у неё уже есть»");
  eq(isPhoneOnCard("   ", card), false, "пробелы — тоже не номер");
}

// ── Причины отказа: прежние слова и прежние коды ────────────────────────────────────────
//
// ⚠️ Что здесь (промт КАРМАНА #1480). Причины отказа, которые ПОВТОРЯЛИСЬ в роутах, названы
// у владельца (`lib/refusal-reasons.ts`): раньше одно и то же было написано в семидесяти
// местах, а код ответа стоял рядом со словами вторым аргументом — и его можно было забыть
// (у сборщика `refusal` умолчание 400, то есть причина «карточки нет» тихо стала бы «плохим
// запросом»).
//
// ⚠️ Проверка — НАСТЯЩИМИ причинами владельца, а не разбором исходника: и слова, и код —
// это то самое, что уходит человеку. Ожидания ниже — то, что отвечали ПРЕЖДНИЕ копии
// правила: функциональность не убыла.
//
// ⚠️ Ожидания лежат здесь как ДАННЫЕ (тот же приём, что в §5.51 гейта `check:brain`): правая
// сторона — «как было», левая — «как стало». Слова здесь и у владельца дублируются намеренно:
// иначе проверка была бы «владелец равен владельцу», а не «человек читает то же, что раньше».
{
  const reasons = [
    { r: BAD_REQUEST, status: 400, text: "Неверный запрос." },
    { r: RATE_LIMITED, status: 429, text: "Слишком часто — попробуйте позже." },
    { r: CARD_NOT_FOUND, status: 404, text: "Номер не найден." },
    { r: NEED_ENTRY_AND_INSTALL, status: 400, text: "Нужны entryId и installId." },
    { r: NEED_ENTRY_ID, status: 400, text: "Нужен entryId." },
    { r: UNKNOWN_ACTION, status: 400, text: "Неизвестное действие." },
    { r: COMMENTS_UNAVAILABLE, status: 503, text: "Комментарии пока недоступны." },
    { r: CABINET_UNAVAILABLE, status: 503, text: "Кабинеты пока недоступны." },
    { r: RATINGS_UNAVAILABLE, status: 503, text: "Оценки пока недоступны." },
    { r: LOGIN_REQUIRED, status: 401, text: "Нужно войти." },
    { r: ORDER_LIMITED, status: 429, text: "Слишком много вызовов подряд — позвоните по номеру." },
    { r: STAFF_ONLY, status: 403, text: "Только персонал." },
    { r: NEED_CARD_ID, status: 400, text: "Нужен id карточки." },
    { r: NOT_YOUR_CARD, status: 403, text: "Это не ваша карточка." },
    { r: WORKER_NOT_FOUND, status: 404, text: "Работник не найден." },
    { r: CLAIM_NOT_FOUND, status: 404, text: "Заявка не найдена." },
    { r: EDIT_NOT_FOUND, status: 404, text: "Правка не найдена." },
    { r: NEED_COMMENT_ID, status: 400, text: "Нужен id комментария." },
    { r: NOT_YOUR_COMMENT, status: 404, text: "Это не комментарий о вашей карточке." },
    { r: COMMENT_NOT_FOUND, status: 404, text: "Комментарий не найден." },
    { r: CARD_NOT_FOUND_IN_COMMENTS, status: 404, text: "Карточка не найдена." },
    { r: COMMENTS_LIMITED, status: 429, text: "Слишком много комментариев подряд — попробуйте позже." },
  ];

  // 1. Прежние слова и прежние коды — у каждой причины.
  for (const { r, status, text } of reasons) {
    eq(r.status, status, `код ответа прежний: «${text}»`);
    eq(r.text, text, `слова прежние: «${text}»`);
  }

  // 2. Тело отказа — прежнее: одно поле `error`, строкой.
  //
  // ⚠️ Раньше роут слал `NextResponse.json({ error: m })` — тело собиралось руками. Теперь его
  // собирает форма владельца (`refusalBody`, `lib/answer.ts`), и человек читает ровно то же.
  for (const { r, text } of reasons) {
    eq(JSON.stringify(refusalBody(r.text)), JSON.stringify({ error: text }), `тело отказа прежнее: «${text}»`);
  }

  // 3. Одна причина — один набор слов: две причины с одними словами — это одна причина под
  //    двумя именами, и правка одной ничего не сказала бы другой.
  const texts = reasons.map((x) => x.text);
  eq(new Set(texts).size, texts.length, "слова у причин разные — ни одна причина не сказана дважды");

  // 4. Расхождения, которые мы НЕ трогали, — остались расхождениями: слова прежние, и решение
  //    за владельцем.
  //
  // ⚠️ Это УДЕРЖАНИЕ состояния, а не проверка правила: пока владелец не выбрал слово, человек
  // читает то, что читал раньше. Проверка падает, если кто-то подменит слово молча.
  eq(CARD_NOT_FOUND.text === CARD_NOT_FOUND_IN_COMMENTS.text, false, "«карточки нет»: слова прежние, расхождение ждёт владельца");
  eq(RATE_LIMITED.text === COMMENTS_LIMITED.text, false, "«потолок исчерпан»: слова прежние, расхождение ждёт владельца");
}

if (failed > 0) {
  console.error(`\nпровалено проверок: ${failed}`);
  process.exit(1);
}
console.log("клиентское состояние записи поездки и запросы из браузера проверены");
