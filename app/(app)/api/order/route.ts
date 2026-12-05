import { NextResponse } from "next/server";
import { createRequest, marketReady } from "@/lib/market";
import { chargeCardBudget } from "@/lib/card-limit";
import { limited } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";
import { HONEYPOT_FIELD, idOf, honeypotFilled, readJsonBody, textOf } from "@/lib/request-input";
import { phoneDigitCount } from "@/lib/phone-key";
import { callLat, callLng } from "@/lib/region";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";

// Вызов из приложения с адресом (спринт 8, п.3): «звонит и сразу свой адрес вводил».
// Тело: { entryId, address, lat?, lng?, phone, note? }. Входа не требует — клиент бизнеса
// не обязан иметь аккаунт; если вошёл, вызов привязывается к нему.
//
// Телефон и адрес клиента — персональные данные, которые он сам отдаёт бизнесу, чтобы тот
// перезвонил. Живут 30 суток (регламент). Тексты согласия — спринт 7.

export const dynamic = "force-dynamic";
const bad = (m: string, status = 400) => NextResponse.json({ error: m }, { status });

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return bad("Неверный запрос.");
  // Honeypot: поле, которое человек не видит. Правило одно на продукт — `honeypotFilled`
  // (`lib/request-input.ts`); здесь оно было второй копией. Имя поля — тоже у владельца
  // (`HONEYPOT_FIELD`): форма рисует поле под тем же именем, и разойтись они могут только
  // молча — ловушка отвечает «как будто всё хорошо», чтобы бот не узнал, что его поймали.
  if (honeypotFilled(body[HONEYPOT_FIELD])) return NextResponse.json({ ok: true });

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
  if (entryId === null) return bad("Нужен entryId.");
  if (address.length < 3) return bad("Нужен адрес.");
  // ⚠️ Счёт цифр — общее правило (`phoneDigitCount`, `lib/phone-key.ts`). Прежде здесь стояла
  // своя выжимка цифр из телефона: правило «сколько цифр в номере» было написано в четырёх
  // местах и в двух видах, и правка одного места ничего не сказала бы остальным.
  if (phoneDigitCount(phone) < 6) return bad("Нужен телефон для обратного звонка.");

  // ⚠️ Общего (сайтового) потолка у этого эндпоинта не было — единственного POST без него.
  // Каждый вызов пишет в `market.request` через общий с приёмом трасс пул (`max: 4`,
  // `lib/track-db.ts`), то есть анонимный флуд здесь бьёт по приёму точек у человека, который
  // уже едет, — ровно то, о чём сказано в потолке краудсигналов. Число взято из соседних
  // полок того же назначения (`sig:all`, 600 в час): потолок должен быть выше любого живого
  // потока и ниже, чтобы флуд не прошёл.
  if (limited("order:all", 600, 60 * 60_000)) {
    return bad("Слишком много вызовов подряд — позвоните по номеру.", 429);
  }
  if (!(await marketReady())) return bad("Вызовы пока недоступны.", 503);

  // Опубликованность — теми же access-правилами, что и для всего мира. Своя копия этого
  // запроса здесь была третьей копией одного и того же чтения; модуль `lib/published-entry.ts`
  // существует ровно для того, чтобы копия была одна.
  //
  // ⚠️ Потолок карточки — ПОСЛЕ подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`): идентификатор карточки приходит из тела, и
  // 20 запросов подряд к произвольному целому числу выжигали лимит чужой карточки — а её
  // посетитель получал 429 и не мог вызвать бизнес.
  const charged = await chargeCardBudget("order", entryId, 20, () => publishedEntry(entryId));
  if (charged.over) return bad("Слишком много вызовов подряд — позвоните по номеру.", 429);
  if (!charged.card) return bad("Номер не найден.", 404);
  const entry = charged.card;
  // Вызов имеет смысл только туда, где его увидят: у карточки должен быть владелец.
  if (!entry.owner) return bad("Этот бизнес пока не принимает вызовы из приложения — позвоните.", 409);

  let customerUserId: number | null = null;
  try {
    const { getPayload } = await import("payload");
    const { default: config } = await import("@payload-config");
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: request.headers });
    if (user) customerUserId = Number(user.id);
  } catch { /* гость */ }

  const id = await createRequest({ entryId, customerUserId, address, lat, lng, phone, note });
  return NextResponse.json({ ok: true, id });
}
