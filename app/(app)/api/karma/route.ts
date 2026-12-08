import { NextResponse } from "next/server";
import { karmaReady, karmaTally, vote, type KarmaAnswer, type Vote } from "@/lib/karma";
import { publishedEntry } from "@/lib/published-entry";
import { chargeCardBudget } from "@/lib/card-limit";
import { limitedSite } from "@/lib/rate-limit";
// ⚠️ Правило «есть ли такой номер у карточки» — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`).
// Раньше оно стояло здесь вторым экземпляром: ключ сверялся с ключами карточки, а слова
// отказа и код ответа были написаны руками — и точно теми же словами, что в `/api/comment`.
// Теперь ключ, слова и код берутся у владельца (см. `cardPhoneOf`).
import { cardPhoneOf } from "@/lib/entry-phones";
import { idOf, installIdOf, readJsonBody } from "@/lib/request-input";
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

// Карма: { entryId, phone?, value: 1 | -1, installId }.
//
// Без сессии и без токена — решение владельца: «пока чтобы плюсовали и минусовали без
// авторизации, чтобы начать жизнь сайта хотя бы; потом привыкнут и заставим авторизоваться».
//
// Что удерживает от накрутки вместо авторизации:
//  1. первичный ключ (запись, номер, устройство) — сколько ни жми, строка одна;
//  2. запись обязана существовать и быть опубликованной — проверяется теми же
//     access-правилами, что и для всего мира (`overrideAccess: false`), значит по чужим
//     и непроверенным номерам голосовать нельзя;
//  3. номер, которому ставят оценку, сверяется с номерами карточки: ключ приходит из
//     тела, и без сверки в таблицу писался любой ключ с цифрой, которого на карточке нет;
//  4. рейт-лимит по ресурсу и общий по сайту: адреса посетителей приложение намеренно не
//     читает, поэтому ключ — карточка, а не клиент. Против распределённой накрутки это не
//     защита, и это принято: цена ошибки здесь — неверное число на карточке, а не утечка.

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.entryId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);

  const entryId = idOf(body.entryId);
  const installId = installIdOf(body.installId);
  const phone = typeof body.phone === "string" ? body.phone : "";
  const value: Vote | null = body.value === 1 ? 1 : body.value === -1 ? -1 : null;

  if (entryId === null || installId === null) {
    return refusalOf(NEED_ENTRY_AND_INSTALL);
  }
  if (value === null) return refusal("Голос — только +1 или −1.");
  // ⚠️ Потолок карточки — ПОСЛЕ того, как карточка подтверждена (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`). Идентификатор карточки приходит из тела, и
  // пока потолок списывался ДО проверки, 120 запросов в минуту к произвольному целому
  // числу выжигали лимит чужой карточки, а легитимный посетитель этой карточки получал
  // 429. Теперь потолок тратит только тот запрос, который доказал, что карточка есть.
  //
  // Общий (сайтовый) потолок — наоборот, стоит РАНЬШЕ и списывается всегда: он защищает
  // сайт от нагрузки, а не карточку от чужих запросов. Раньше он стоял в одной строке с
  // карточным, и короткое замыкание съедало его при превышении карточного.
  if (limitedSite("karma:all", 900, 60 * 60_000)) {
    return refusalOf(RATE_LIMITED);
  }
  if (!(await karmaReady())) return refusalOf(RATINGS_UNAVAILABLE);

  const charged = await chargeCardBudget("karma", entryId, 120, () => publishedEntry(entryId));
  if (charged.over) return refusalOf(RATE_LIMITED);
  if (!charged.card) return refusalOf(CARD_NOT_FOUND);
  const entry = charged.card;

  // Ключ номера приходит из тела, а раньше только нормализовался: любую строку с цифрой
  // можно было записать в `crowd.karma` как `phone_key`, которого на карточке нет. На
  // отображение это не влияло (виджет рисуется по номерам карточки), но таблица получала
  // мусор на год — ретеншн кармы 365 дней. Теперь ключ сверяется с номерами карточки.
  //
  // ⚠️ Проверка «есть ли такой номер у карточки» — общим правилом (`cardPhoneOf`,
  // `lib/entry-phones.ts`): и слова отказа, и код ответа живут там же, а не здесь.
  // Раньше слова «У этой карточки нет такого номера.» и код 409 были написаны здесь и в
  // `/api/comment` — одинаково, — то есть одна причина жила в двух местах.
  const card = cardPhoneOf(phone, entry.phones ?? []);
  if (card.refusal) return refusalOf(card.refusal);

  const r = await vote(entryId, card.raw, installId, value);
  if (r === "bad_target") return refusal("У этого поля нет номера — оценивать нечего.");
  // ⚠️ Итог на карточке знает только сервер: он один считает строки `crowd.karma`.
  //
  // Раньше ответ называл лишь состояние СВОЕГО голоса, а итог на карточке виджет считал
  // сам — и считал по памяти о своём голосе, которая стоило один раз разойтись с базой
  // (обрыв связи в момент голосования, недоступное хранилище), как на карточке оставался
  // «+1», которого в базе нет. Разбор — `lib/karma-client.ts`.
  const tally = await karmaTally(entryId, card.key);
  // ⚠️ Форма ответа — у владельца (`KarmaAnswer`, `lib/karma.ts`), и роут НАЗЫВАЕТ её:
  // иначе ответ и форма разошлись бы, а TypeScript проверил бы ответ по копии у
  // потребителя, а не по той, которую сервер шлёт на самом деле.
  const answer: KarmaAnswer = {
    ok: true,
    state: r === "cleared" ? 0 : value,
    up: tally.up,
    down: tally.down,
  };
  return NextResponse.json(answer);
}
