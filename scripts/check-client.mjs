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
  browserStore,
  clearSession,
  createQueueRunner,
  deliverThenClose,
  loadQueue,
  loadSession,
  LS_QUEUE,
  LS_SESSION,
  saveQueue,
  saveSession,
  ServerRefusal,
  storeGet,
  storeRemove,
  storeSet,
} from "../lib/track-client.ts";
import { IDLE, idleClear, idleReset, idleTick, newIdleState } from "../lib/track-idle.ts";
import { postJson } from "../lib/client-post.ts";
import { createSuggestRunner, SUGGEST_DEBOUNCE_MS } from "../lib/suggest-client.ts";

let failed = 0;
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => { console.error(`✗ ${m}`); failed++; };
const eq = (a, b, m) => (a === b ? ok(`${m}: ${a}`) : fail(`${m}: получено ${a}, ожидалось ${b}`));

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
  } finally {
    globalThis.fetch = realFetch;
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
    await sleep(20);
    eq(m.calls.length, 1, "первый запрос ушёл");
    runner.ask("Ленина");
    await sleep(20);
    eq(m.calls.length, 2, "второй запрос ушёл");
    // Отвечаем ПРЕЖДНИМ: его ответ на экране появиться не должен.
    m.calls[0].reply(["Ленина, 1"]);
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
    await sleep(80);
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
    await sleep(20);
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
    await sleep(20);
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
    await sleep(20);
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
    await sleep(20);
    eq(seen.length, 1, "отказ сервера — ответ");
    eq(seen[0].trouble, "Подсказки сейчас недоступны", "слова отказа доехали");
  }

  // 7. Пауза перед запросом — одно число на продукт: и адреса, и организации спрашивают
  //    одинаково.
  eq(SUGGEST_DEBOUNCE_MS, 180, "пауза перед запросом подсказок — одно число");
}

if (failed > 0) {
  console.error(`\nпровалено проверок: ${failed}`);
  process.exit(1);
}
console.log("клиентское состояние записи поездки и запросы из браузера проверены");
