import { NextResponse } from "next/server";
import { createRequest, marketReady, type OrderAnswer } from "@/lib/market";
import { chargeCardBudget } from "@/lib/card-limit";
import { limitedSite } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";
import { HONEYPOT_FIELD, idOf, honeypotFilled, readJsonBody, textOf } from "@/lib/request-input";
import { phoneAccepted, MIN_DIGITS_CALLBACK } from "@/lib/phone-key";
import { callLat, callLng } from "@/lib/region";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя.
import {
  BAD_REQUEST,
  CARD_NOT_FOUND,
  NEED_ENTRY_ID,
  ORDER_LIMITED,
} from "@/lib/refusal-reasons";
import { sessionUserId } from "@/lib/session";

// Вызов из приложения с адресом (спринт 8, п.3): «звонит и сразу свой адрес вводил».
// Тело: { entryId, address, lat?, lng?, phone, note? }. Входа не требует — клиент бизнеса
// не обязан иметь аккаунт; если вошёл, вызов привязывается к нему.
//
// Телефон и адрес клиента — персональные данные, которые он сам отдаёт бизнесу, чтобы тот
// перезвонил. Живут 30 суток (регламент). Тексты согласия — спринт 7.

export const dynamic = "force-dynamic";

/**
 * Ответ — ФОРМОЙ владельца (`OrderAnswer`, `lib/market.ts`).
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true, id }` по памяти, а
 * `NextResponse.json()` принимает `any` — то есть TypeScript тело НЕ проверял вовсе.
 *
 * ⚠️ И в теле был МЁРТВЫЙ ПОЛЕ: `id` номера вызова. Читателей у него не было ни одного
 * (проверено поиском по всем файлам: `/api/order` зовёт только `components/EntryActions.tsx`,
 * а тот читает лишь `ok`/`error`), — а держать поле, которое никто не читает, значит читать
 * его как часть контракта. Тот же довод, что и у поля `state` в ответе `/api/claim`: поле
 * убрано, тело ответа — `{ ok: true }`.
 */
const answer = (a: OrderAnswer): NextResponse => NextResponse.json(a);

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);
  // Honeypot: поле, которое человек не видит. Правило одно на продукт — `honeypotFilled`
  // (`lib/request-input.ts`); здесь оно было второй копией. Имя поля — тоже у владельца
  // (`HONEYPOT_FIELD`): форма рисует поле под тем же именем, и разойтись они могут только
  // молча — ловушка отвечает «как будто всё хорошо», чтобы бот не узнал, что его поймали.
  if (honeypotFilled(body[HONEYPOT_FIELD])) return answer({ ok: true });

  const entryId = idOf(body.entryId);
  // ⚠️ Границы полей — общими правилами (`lib/form-limits.ts`): те же числа стоят в форме
  // вызова, и правило обязано быть одно.
  const address = textOf(body.address, MAX_ADDRESS);
  const phone = textOf(body.phone, MAX_PHONE);
  const note = textOf(body.note, MAX_NOTE);
  // ⚠️ Границы координат — у владельца (`callLat`/`callLng`, `lib/region.ts`): то же самое
  // правило «похоже ли это на Малмыж» лежит в `data/region.json` вместе с границей карты,
  // и своя копия чисел в роуте разошлась бы с ним молча.
  const lat = callLat(body.lat);
  const lng = callLng(body.lng);
  if (entryId === null) return refusalOf(NEED_ENTRY_ID);
  if (address.length < 3) return refusal("Нужен адрес.");
  // ⚠️ «Телефон ли это» — общее правило (`phoneAccepted`, `lib/phone-key.ts`): и форма, и
  // длина в одном месте. Проверка была «есть ли цифры и хватает ли их», а вопрос был
  // «телефон ли это»: клиент писал «тел 8912000 вожу газель», и это проходило — а в кабинете
  // бизнеса такая строка показывалась ССЫЛКОЙ «позвонить» на `tel:8912000`, то есть бизнес
  // звонил не туда. Комментарий в кабинете прямо обещал обратное: «телефон клиента сервер
  // принимает только с цифрами» (`components/CabinetOwner.tsx`) — код расходился с тем, что
  // сам же объявлял.
  //
  // ⚠️ Порт «сколько цифр» — у владельца (`MIN_DIGITS_CALLBACK`, `lib/phone-key.ts`): шесть
  // цифр, как и было. Он НЕ равен порогу очереди правок справочника (пять цифр) — числа
  // прежние, а решение свести их к одному — за владельцем.
  if (!phoneAccepted(phone, MIN_DIGITS_CALLBACK)) {
    return refusal("Нужен телефон для обратного звонка.");
  }

  // ⚠️ Общего (сайтового) потолка у этого эндпоинта не было — единственного POST без него.
  // Каждый вызов пишет в `market.request` через общий с приёмом трасс пул (`max: 4`,
  // `lib/track-db.ts`), то есть анонимный флуд здесь бьёт по приёму точек у человека, который
  // уже едет, — ровно то, о чём сказано в потолке краудсигналов. Число взято из соседних
  // полок того же назначения (`sig:all`, 600 в час): потолок должен быть выше любого живого
  // потока и ниже, чтобы флуд не прошёл.
  if (limitedSite("order:all", 600, 60 * 60_000)) {
    return refusalOf(ORDER_LIMITED);
  }
  if (!(await marketReady())) return refusal("Вызовы пока недоступны.", 503);

  // Опубликованность — теми же access-правилами, что и для всего мира. Своя копия этого
  // запроса здесь была третьей копией одного и того же чтения; модуль `lib/published-entry.ts`
  // существует ровно для того, чтобы копия была одна.
  //
  // ⚠️ Потолок карточки — ПОСЛЕ подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`): идентификатор карточки приходит из тела, и
  // 20 запросов подряд к произвольному целому числу выжигали лимит чужой карточки — а её
  // посетитель получал 429 и не мог вызвать бизнес.
  const charged = await chargeCardBudget("order", entryId, 20, () => publishedEntry(entryId));
  if (charged.over) return refusalOf(ORDER_LIMITED);
  if (!charged.card) return refusalOf(CARD_NOT_FOUND);
  const entry = charged.card;
  // Вызов имеет смысл только туда, где его увидят: у карточки должен быть владелец.
  if (!entry.owner) return refusal("Этот бизнес пока не принимает вызовы из приложения — позвоните.", 409);

  // ⚠️ «Кто пришёл» — у владельца (`sessionUserId`, `lib/session.ts`): правило было написано в
  // десяти местах, и здесь оно было своим. Политика МЯГКАЯ (сломанная сессия — гость): вход
  // здесь не обязателен, и вызов без входа разрешён.
  const customerUserId = await sessionUserId(request.headers);

  // ⚠️ Номер вызова (`id`) в ответ НЕ выносится: читателей у него не было ни одного (см.
  // форму владельца выше), а держать поле, которое никто не читает, значит читать его как
  // часть контракта. Поведение прежнее: человек по-прежнему видит «Вызов отправлен — вам
  // перезвонят.».
  await createRequest({ entryId, customerUserId, address, lat, lng, phone, note });
  return answer({ ok: true });
}
