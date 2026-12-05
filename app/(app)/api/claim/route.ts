import { NextResponse } from "next/server";
import { createClaim, marketReady, type ClaimAnswer } from "@/lib/market";
import { limited } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";
import { idOf, readJsonBody } from "@/lib/request-input";
import { refusal } from "@/lib/refusal";
import { sessionUser } from "@/lib/session";
// «Это мой бизнес»: заявка от вошедшего посетителя на опубликованную запись.
// Подтверждает персонал звонком (см. lib/market-ddl.ts). Тело: { entryId }.
//
// ⚠️ Отказ — общим правилом (`refusal`, `lib/refusal.ts`): тело отказа и его форма —
// одна на продукт. Здесь стояла своя копия (`const bad = … => NextResponse.json({ error: m })`),
// и таких копий было шесть.

export const dynamic = "force-dynamic";

/**
 * Ответ — ФОРМОЙ владельца (`ClaimAnswer`, `lib/market.ts`).
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true, status }` по памяти, а
 * `NextResponse.json()` принимает `any` — то есть TypeScript тело НЕ проверял вовсе, — а
 * браузер (`components/EntryActions.tsx`) читал поле по КОПИИ формы
 * (`r.body as { status?: number }`).
 */
const answer = (a: ClaimAnswer): NextResponse => NextResponse.json(a);

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusal("Неверный запрос.");
  const entryId = idOf(body.entryId);
  if (entryId === null) return refusal("Нужен entryId.");
  if (!(await marketReady())) return refusal("Кабинеты пока недоступны.", 503);

  // ⚠️ «Кто пришёл» — у владельца (`sessionUser`, `lib/session.ts`): правило было написано в
  // десяти местах, и здесь оно было своим. Политика СТРОГАЯ: ошибка чтения сессии уходит
  // наверх (пятисотка), а не «нужно войти» — как и раньше в этом роуте.
  const user = await sessionUser(request.headers);
  if (!user) return refusal("Нужно войти.", 401);

  // Потолок: заявка подаётся сессией без роли, а сессия бесплатна и заводится автоматически.
  // Без него один человек оставлял заявку на каждую опубликованную карточку без владельца,
  // а персонал потом обязан по каждой позвонить. Ключ — человек, а не ресурс: заявок на
  // разные карточки может быть несколько, и это законно.
  if (limited(`claim:${Number(user.id)}`, 10)) {
    return refusal("Слишком много заявок подряд — попробуйте позже.", 429);
  }

  // Карточка — теми же access-правилами, что и для всего мира: только опубликованная.
  // ⚠️ Раньше здесь стояла своя копия того же запроса (`payload.find` с `overrideAccess:
  // false`, `depth: 0`) — а модуль `lib/published-entry.ts` создан ровно для того, чтобы
  // копия была одна: правило «опубликовано» живёт в access-правиле коллекции, и вторая
  // его копия опаснее всего там, где её никто не видит.
  const entry = await publishedEntry(entryId);
  if (!entry) return refusal("Номер не найден.", 404);
  if (entry.owner) return refusal("У этой карточки уже есть владелец.", 409);

  const r = await createClaim(entryId, Number(user.id));
  // Клиенту нужен ФАКТИЧЕСКИЙ статус заявки, а не «заявка отправлена». Переоткрыть отклонённую
  // или уже подтверждённую кнопка не может, и прежний ответ («created»/«exists») различал
  // именно это — но клиент его не читал и рисовал «мы позвоним подтвердить» по любому ответу.
  // Теперь сервер отдаёт состояние заявки, и человек видит правду: ждёт звонка, отказ или
  // «ваша карточка». Поле `state` («created»/«exists») в ответ не вынесено: читателей у него
  // не было ни одного, и держать его — значит читать его как часть контракта.
  return answer({ ok: true, status: r.status });
}
