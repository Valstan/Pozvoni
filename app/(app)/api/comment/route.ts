import { NextResponse } from "next/server";
import {
  PAGE_FIRST,
  PAGE_MORE,
  PER_DEVICE_DAY,
  PER_DEVICE_PER_ENTRY_DAY,
  addComment,
  commentsReady,
  listComments,
  removeOwnComment,
  reportComment,
  type CommentActionAnswer,
  type CommentFeedAnswer,
  type CommentItem,
} from "@/lib/comments";
// ⚠️ Слова отказа и тип причины — у ВЛАДЕЛЬЦА (`lib/comment-text.ts`). Раньше `BadText`
// брался из `@/lib/comments`, а тот модуль переэкспортировал его из владельца: у правила
// было два пути импорта. Теперь путь один — как у `COMMENT_TEXT_MESSAGES` рядом.
import { COMMENT_TEXT_MESSAGES, type BadText } from "@/lib/comment-text";
// ⚠️ Ключи номеров карточки и проверка «есть ли такой номер у карточки» — у ВЛАДЕЛЬЦА
// (`lib/entry-phones.ts`). Раньше здесь стояла вторая копия: свой набор ключей и те же слова
// отказа, что в `/api/karma`, — одна причина в двух местах.
import { cardPhoneKeys, cardPhoneOf } from "@/lib/entry-phones";
import { publishedEntry } from "@/lib/published-entry";
import { chargeCardBudget } from "@/lib/card-limit";
import { limited, limitedSite } from "@/lib/rate-limit";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя. Заголовки (`HEADERS`) — свои у этого
// эндпоинта: лента и отказ не должны остаться в кэше браузера.
import {
  BAD_REQUEST,
  CARD_NOT_FOUND_IN_COMMENTS,
  COMMENTS_LIMITED,
  COMMENTS_UNAVAILABLE,
  COMMENT_NOT_FOUND,
  NEED_ENTRY_ID,
  RATE_LIMITED,
  UNKNOWN_ACTION,
} from "@/lib/refusal-reasons";
import { HONEYPOT_FIELD, idFromText, idOf, honeypotFilled, installIdOf, readJsonBody, textOf } from "@/lib/request-input";

// Комментарии под номерами справочника (решение владельца 2026-09-10). Логика —
// lib/comments.ts, правила для людей — /pravila, разбор — docs/COMMENTS.md.
//
// GET  ?entryId=…&before=…                       — лента карточки (курсор по id)
// POST { entryId, phone?, text, installId, website? } — опубликовать
// POST { action: "report", commentId, installId }    — пожаловаться
// POST { action: "remove", commentId, installId }    — удалить свой
//
// Без сессии — как карма: «пока без авторизации, чтобы начать жизнь сайта».
//
// ⚠️ Неиндексируемость текста третьих лиц держится ДВУМЯ слоями, и оба надо сохранять:
// лента не попадает в серверный HTML (грузится этим роутом), а `/api/` закрыт в
// app/robots.ts. Поисковые роботы исполняют JS, поэтому первый слой без второго не держит.

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: HEADERS });
// ⚠️ Отказ — тело по общему правилу (`refusal`, `lib/refusal.ts`), а заголовки — свои у этого
// эндпоинта: лента и отказ не должны остаться в кэше браузера. Здесь стояла своя копия
// тела отказа (`json({ error }, status)`), и `NextResponse.json()` принимает `any` — то есть
// TypeScript её не проверял вовсе.
const bad = (error: string, status = 400) => refusal(error, status, HEADERS);

const SAID: Record<BadText | "too_many", string> = {
  // ⚠️ Слова отказа по ТЕКСТУ — общие (`COMMENT_TEXT_MESSAGES`, `lib/comment-text.ts`):
  // их показывает и сервер, и форма в браузере, а копия этих строк в двух местах
  // разошлась бы при первой правке формулировки — а человек читает именно их.
  ...COMMENT_TEXT_MESSAGES,
  // «too_many» — не про текст, а про потолок с устройства, поэтому его слова здесь.
  too_many:
    `С одного устройства — не больше ${PER_DEVICE_PER_ENTRY_DAY} комментариев к карточке ` +
    `и ${PER_DEVICE_DAY} всего за сутки.`,
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const entryId = idFromText(url.searchParams.get("entryId"));
  const beforeRaw = url.searchParams.get("before");
  const before = beforeRaw ? idFromText(beforeRaw) : null;
  // ⚠️ `before` — тоже идентификатор (курсор по id), и он уходит в запрос как `integer`:
  // значение вне int4 роняло бы его. Поэтому и он проходит через то же правило.
  const beforeBad = beforeRaw !== null && beforeRaw !== "" && before === null;
  if (entryId === null || beforeBad) {
    return refusalOf(NEED_ENTRY_ID, HEADERS);
  }

  // ⚠️ У ЛЕНТЫ потолка не было вовсе, и это стоило дороже, чем кажется на первый взгляд.
  //
  // Лента — самый частый анонимный путь в приложении: открыл карточку, раскрыл комментарии.
  // И он ходит в ТОТ ЖЕ пул подключений, что принимает точки записи поездок
  // (`lib/track-db.ts`, `max: 4`), — дважды на запрос: `commentsReady` (`to_regclass`) и
  // `listComments` — плюс запрос к Payload за самой карточкой. Ровно тот довод, который
  // записан в `/api/signal` («анонимный флуд здесь бьёт не по счётчику, а по приёму трасс у
  // человека, который уже едет») и в `/api/order`. У ветки POST потолок был (`cmt:all` и
  // потолок карточки), у ветки GET — ни одного: правило «у публичного эндпоинта есть свой
  // потолок» было написано по одному разу на роут и вот здесь не дописано.
  //
  // Общий (сайтовый) потолок стоит РАНЬШЕ и списывается всегда — он защищает сайт от
  // нагрузки, а карточный — карточку от чужих запросов (тот же порядок, что у POST).
  if (limitedSite("cmt-feed:all", 600)) {
    return refusalOf(RATE_LIMITED, HEADERS);
  }
  if (!(await commentsReady())) return refusalOf(COMMENTS_UNAVAILABLE, HEADERS);

  // ⚠️ Потолок карточки — ПОСЛЕ подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`), и это ОТДЕЛЬНОЕ правило от публикации:
  // свой ключ (`cmt-feed:` против `cmt:`), свои числа, своё окно. Смешивать их нельзя —
  // чтение ленты съедало бы потолок публикации, и человек, открывший карточку, получал бы
  // отказ «слишком часто» при публикации своего комментария.
  const charged = await chargeCardBudget("cmt-feed", entryId, 60, () => publishedEntry(entryId));
  if (charged.over) return refusalOf(RATE_LIMITED, HEADERS);
  if (!charged.card) return refusalOf(CARD_NOT_FOUND_IN_COMMENTS, HEADERS);
  const entry = charged.card;

  const limit = before === null ? PAGE_FIRST : PAGE_MORE;
  const rows: CommentItem[] = await listComments(entryId, cardPhoneKeys(entry.phones), before, limit + 1);
  // ⚠️ Форма ответа — у владельца (`CommentFeedAnswer`, `lib/comments.ts`), и роут НАЗЫВАЕТ
  // её: иначе ответ и форма разошлись бы, а TypeScript проверил бы ответ по копии у
  // потребителя, а не по той, которую сервер шлёт на самом деле.
  const answer: CommentFeedAnswer = { items: rows.slice(0, limit), more: rows.length > limit };
  return json(answer);
}

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.installId` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST, HEADERS);

  // Та же проверка, что у краудсигналов и кармы: псевдоним устройства — не любая строка.
  const installId = installIdOf(body.installId);
  if (installId === null) return bad("Нужен installId.");
  if (!(await commentsReady())) return refusalOf(COMMENTS_UNAVAILABLE, HEADERS);

  const action = body.action ?? "add";

  if (action === "report" || action === "remove") {
    const commentId = idOf(body.commentId);
    if (commentId === null) return bad("Нужен commentId.");
    if (limited(`cmt-act:${commentId}`, 30)) return refusalOf(RATE_LIMITED, HEADERS);
    if (action === "report") {
      // ⚠️ Общий потолок именно здесь, до записи в базу. Раньше он стоял только на ветке
      // `add`, и это оставляло жалобы без предела: «три жалобы с разных устройств» держатся
      // на первичном ключе (комментарий, устройство), а устройство — это строка, которую
      // присылает клиент, то есть три написанных с нуля псевдонима скрывали любой
      // комментарий за три запроса. Потолок на час: жаловаться на сто комментариев подряд
      // человек не приходит, а обход всей ленты — приходит.
      if (limitedSite("cmt:report", 120, 60 * 60_000)) {
        return bad("Слишком много жалоб подряд — попробуйте позже.", 429);
      }
      const r = await reportComment(commentId, installId);
      if (r === "not_found") {
        return refusalOf(COMMENT_NOT_FOUND, HEADERS);
      }
      const answer: CommentActionAnswer = { ok: true, hidden: r === "hidden" };
      return json(answer);
    }
    const r = await removeOwnComment(commentId, installId);
    if (r === "not_found") return refusalOf(COMMENT_NOT_FOUND, HEADERS);
    if (r === "not_yours") {
      return bad("Удалить можно только свой комментарий — с того же устройства, где писали.", 403);
    }
    const answer: CommentActionAnswer = { ok: true };
    return json(answer);
  }

  if (action !== "add") return refusalOf(UNKNOWN_ACTION, HEADERS);

  // Honeypot: бот не узнаёт, что его поймали. Правило одно на продукт — `honeypotFilled`
  // (`lib/request-input.ts`); здесь оно было второй копией, написанной иначе. Имя поля —
  // тоже у владельца (`HONEYPOT_FIELD`), как и разметка поля в форме
  // (`components/Honeypot.tsx`).
  if (honeypotFilled(body[HONEYPOT_FIELD])) {
    const answer: CommentActionAnswer = { ok: true };
    return json(answer);
  }

  const entryId = idOf(body.entryId);
  if (entryId === null) return refusalOf(NEED_ENTRY_ID, HEADERS);
  // Ключ — ресурс, не клиент: адресов посетителей у приложения нет. Пять в минуту на
  // карточку и шестьдесят в час на весь сайт — своё число, а не списанное с /api/suggest:
  // комментариев к одной карточке законно больше, чем предложений на весь справочник.
  //
  // ⚠️ Потолок карточки — ПОСЛЕ подтверждения карточки (общее правило —
  // `chargeCardBudget`, `lib/card-limit.ts`). Идентификатор карточки приходит из тела, и
  // пять запросов в минуту к произвольному целому числу выжигали лимит чужой карточки:
  // её посетитель получал 429 и не мог написать комментарий. Общий (сайтовый) потолок
  // стоит раньше и списывается всегда — он защищает сайт от нагрузки.
  if (limitedSite("cmt:all", 60, 60 * 60_000)) {
    return refusalOf(COMMENTS_LIMITED, HEADERS);
  }

  const charged = await chargeCardBudget("cmt", entryId, 5, () => publishedEntry(entryId));
  if (charged.over) return refusalOf(COMMENTS_LIMITED, HEADERS);
  if (!charged.card) return refusalOf(CARD_NOT_FOUND_IN_COMMENTS, HEADERS);
  const entry = charged.card;

  // ⚠️ Ключ номера — и проверка «есть ли такой номер у карточки» — общим правилом
  // (`cardPhoneOf`, `lib/entry-phones.ts`): слова отказа и код ответа живут у владельца
  // причины, а не здесь. Поведение прежнее: номер без цифр — отзыв об организации целиком
  // (ключ организации), а не карточный — отказ с одними словами и одним кодом.
  const phoneRaw = typeof body.phone === "string" ? body.phone : "";
  const card = cardPhoneOf(phoneRaw, entry.phones);
  if (card.refusal) return refusalOf(card.refusal, HEADERS);
  const key = card.key;

  // Чтение текста из тела — общим правилом `textOf` (`lib/request-input.ts`), а не своей
  // копией: правило одно на продукт, и «не строка — пустая строка» должно говориться
  // везде одинаково. Обрезка здесь — страховка от километра текста в теле запроса;
  // принимается текст до 400 знаков (`lib/comments.ts`), а всё, что длиннее, отклоняется
  // словами — и при старом, и при новом чтении одинаково.
  const text = textOf(body.text, 2000);
  const r = await addComment(entryId, key, text, installId);
  if (!r.ok) return bad(SAID[r.reason], r.reason === "too_many" ? 429 : 400);
  const answer: CommentActionAnswer = { ok: true, id: r.id };
  return json(answer);
}
