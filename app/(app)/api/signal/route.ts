import { NextResponse } from "next/server";
import { crowdReady, recordAnswer, recordCall, type Outcome, type SignalAnswer } from "@/lib/crowd-signals";
import { publishedEntry } from "@/lib/published-entry";
import { chargeCardBudget } from "@/lib/card-limit";
import { limitedSite } from "@/lib/rate-limit";
import { idOf, installIdOf, readJsonBody } from "@/lib/request-input";
import { refusal } from "@/lib/refusal";

// Краудсигналы: { action: "call" | "answer", entryId, installId, outcome?, priceMismatch? }
//
// Без сессии и без токена: сигнал анонимен по построению (спринт 5, п.5). Что удерживает
// от накрутки — первичный ключ (номер, устройство, день): сколько ни шли, строка одна.
// Что удерживает от мусора — запись должна существовать и быть опубликованной: по чужим
// и непроверенным номерам сигналов нет.

export const dynamic = "force-dynamic";

/**
 * Ответ — ФОРМОЙ владельца (`SignalAnswer`, `lib/crowd-signals.ts`).
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true }` по памяти, а
 * `NextResponse.json()` принимает `any` — то есть TypeScript тело НЕ проверял вовсе.
 */
const answer = (a: SignalAnswer): NextResponse => NextResponse.json(a);

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusal("Неверный запрос.");

  const entryId = idOf(body.entryId);
  const installId = installIdOf(body.installId);
  if (entryId === null || installId === null) {
    return refusal("Нужны entryId и installId.");
  }

  // ⚠️ Потолка не было вовсе, и это стоило дороже, чем кажется: каждый POST идёт в пул
  // соединений — тот же, что принимает точки записи поездок, `max: 4` (`lib/track-db.ts`).
  // Анонимный флуд здесь бьёт не по счётчику, а по приёму трасс у человека, который уже
  // едет. Ключ — ресурс, а не клиент: адресов посетителей у приложения нет намеренно.
  //
  // ⚠️ Потолок КАРТОЧКИ — после подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`): идентификатор карточки приходит из тела, и
  // 30 запросов в минуту к произвольному целому числу выжигали лимит чужой карточки, а
  // её посетитель получал 429. Общий потолок стоит раньше и списывается всегда — он
  // защищает сайт от нагрузки.
  if (limitedSite("sig:all", 600, 60 * 60_000)) {
    return refusal("Слишком часто — попробуйте позже.", 429);
  }

  if (!(await crowdReady())) return refusal("Сигналы пока недоступны.", 503);

  // Опубликованность проверяется теми же access-правилами, что и для всего мира.
  const charged = await chargeCardBudget("sig", entryId, 30, () => publishedEntry(entryId));
  if (charged.over) return refusal("Слишком часто — попробуйте позже.", 429);
  if (!charged.card) return refusal("Номер не найден.", 404);

  if (body.action === "call") {
    await recordCall(entryId, installId);
    return answer({ ok: true });
  }

  if (body.action === "answer") {
    const outcome: Outcome =
      body.outcome === "answered" ? "answered" : body.outcome === "no_answer" ? "no_answer" : "unknown";
    await recordAnswer(entryId, installId, outcome, body.priceMismatch === true);
    return answer({ ok: true });
  }

  return refusal("Неизвестное действие.");
}
