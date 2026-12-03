import { NextResponse } from "next/server";
import { createRequest, marketReady } from "@/lib/market";
import { chargeCardBudget } from "@/lib/card-limit";
import { limited } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";
import { idOf, honeypotFilled, textOf } from "@/lib/request-input";
import { phoneDigitCount } from "@/lib/phone-key";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";

// Вызов из приложения с адресом (спринт 8, п.3): «звонит и сразу свой адрес вводил».
// Тело: { entryId, address, lat?, lng?, phone, note? }. Входа не требует — клиент бизнеса
// не обязан иметь аккаунт; если вошёл, вызов привязывается к нему.
//
// Телефон и адрес клиента — персональные данные, которые он сам отдаёт бизнесу, чтобы тот
// перезвонил. Живут 30 суток (регламент). Тексты согласия — спринт 7.

export const dynamic = "force-dynamic";
const bad = (m: string, status = 400) => NextResponse.json({ error: m }, { status });
const num = (v: unknown, min: number, max: number) => (typeof v === "number" && v >= min && v <= max ? v : null);

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try { body = (await request.json()) as Record<string, unknown>; } catch { return bad("Неверный запрос."); }
  // Honeypot: поле, которое человек не видит. Правило одно на продукт — `honeypotFilled`
  // (`lib/request-input.ts`); здесь оно было второй копией.
  if (honeypotFilled(body.website)) return NextResponse.json({ ok: true });

  const entryId = idOf(body.entryId);
  // ⚠️ Границы полей — общими правилами (`lib/form-limits.ts`): те же числа стоят в форме
  // вызова, и правило обязано быть одно.
  const address = textOf(body.address, MAX_ADDRESS);
  const phone = textOf(body.phone, MAX_PHONE);
  const note = textOf(body.note, MAX_NOTE);
  const lat = num(body.lat, 56.4, 56.6);
  const lng = num(body.lng, 50.5, 50.9);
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
