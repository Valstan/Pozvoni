import { NextResponse } from "next/server";
import { rate, ratingsReady, type RateAnswer } from "@/lib/ratings";
import { publishedEntry } from "@/lib/published-entry";
import { chargeCardBudget } from "@/lib/card-limit";
import { limitedSite } from "@/lib/rate-limit";
import { isOwnCard } from "@/lib/entry-owner";
import { sessionUserId } from "@/lib/session";
import { idOf, installIdOf, readJsonBody } from "@/lib/request-input";
import { MAX_STARS, MIN_STARS } from "@/lib/form-limits";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя.
import {
  BAD_REQUEST,
  CARD_NOT_FOUND,
  NEED_ENTRY_AND_INSTALL,
  RATE_LIMITED,
  RATINGS_UNAVAILABLE,
} from "@/lib/refusal-reasons";

// Звёзды бизнесу или его работнику (спринт 9). Тело: { entryId, workerId?, stars, installId }.
// Анонимно — решение владельца 2026-09-10; один голос на устройство в день — первичный ключ.
// Только карточкам с владельцем: у кого нет кабинета, у того нет и рейтинга. И владелец не
// оценивает себя (см. `lib/entry-owner.ts`).

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);
  const entryId = idOf(body.entryId);
  // Работник: любое НЕПРИГОДНОЕ значение — как «работника нет» (0 = голос за фирму).
  // Значение вне диапазона int4 раньше доходило до базы и роняло запрос.
  const rawWorkerId = idOf(body.workerId);
  const workerId = rawWorkerId !== null && rawWorkerId > 0 ? rawWorkerId : 0;
  const stars = typeof body.stars === "number" ? body.stars : NaN;
  const installId = installIdOf(body.installId);
  if (entryId === null || installId === null) return refusalOf(NEED_ENTRY_AND_INSTALL);

  // Потолка не было: каждый POST идёт в пул соединений, общий с приёмом трасс. Ключ —
  // ресурс, а не клиент (адресов посетителей приложение намеренно не читает).
  //
  // ⚠️ Потолок карточки — ПОСЛЕ подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`): идентификатор карточки приходит из тела, и
  // 30 запросов в минуту к произвольному целому числу выжигали лимит чужой карточки, а
  // её посетитель получал 429. Общий (сайтовый) потолок стоит раньше и списывается всегда.
  if (limitedSite("rate:all", 300, 60 * 60_000)) {
    return refusalOf(RATE_LIMITED);
  }

  if (!(await ratingsReady())) return refusalOf(RATINGS_UNAVAILABLE);

  const charged = await chargeCardBudget("rate", entryId, 30, () => publishedEntry(entryId));
  if (charged.over) return refusalOf(RATE_LIMITED);
  if (!charged.card) return refusalOf(CARD_NOT_FOUND);
  const entry = charged.card;
  if (!entry.owner) return refusal("Оценивать можно только бизнес с кабинетом.", 409);

  // Конфликт интересов: владелец не оценивает себя. Раньше эндпоинт сессию не читал вовсе,
  // поэтому владелец, вошедший в «ПОЗВОНИ», ставил звёзды своему же бизнесу и своим же
  // работникам — а это единственный случай, где оценка заведомо не о чужом опыте.
  //
  // Читаем сессию только здесь и только чтобы спросить одно поле. Стоимость — одна проверка
  // подписи куки; посторонний (без куки) платит ноль, и это правильно: он голосует как и раньше.
  // Ошибка разбора куки означает «сессии нет» — анонимный голосование не отменяет, и новой
  // дыры тут не появляется: анонимный голос и раньше был разрешён.
  const viewerId = await sessionUserId(request.headers);
  if (isOwnCard(entry.owner, viewerId)) {
    return refusal("Свою карточку и своих работников оценить нельзя.", 409);
  }

  const r = await rate(entryId, workerId, installId, stars);
  // Текст отказа называет те же числа, что и проверяет сервер, — они живут в общем
  // модуле (`MIN_STARS`/`MAX_STARS`, `lib/form-limits.ts`), а не написаны здесь словами.
  if (r === "bad_stars") return refusal(`Звёзды — от ${MIN_STARS} до ${MAX_STARS}.`);
  if (r === "no_worker") return refusal("Такого работника нет.", 404);
  // ⚠️ Форма ответа — у владельца (`RateAnswer`, `lib/ratings.ts`), и роут НАЗЫВАЕТ её:
  // иначе ответ и форма разошлись бы, а TypeScript проверил бы ответ по копии у
  // потребителя, а не по той, которую сервер шлёт на самом деле.
  const answer: RateAnswer = { ok: true };
  return NextResponse.json(answer);
}
