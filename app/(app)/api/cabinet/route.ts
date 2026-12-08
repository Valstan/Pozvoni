import { NextResponse } from "next/server";
import { approveClaim, markRequest, marketReady, ownedEntries, ownsEntry, rejectClaim, updateOwnCard, type CardPatch } from "@/lib/market";
import { addWorker, removeWorker } from "@/lib/ratings";
import {
  MAX_PHONES_PER_ENTRY,
  approveEntryEdit,
  entryEditsReady,
  rejectEntryEdit,
} from "@/lib/entry-edits";
import { commentEntryId, commentsReady, demandByOwner, hideByStaff, restoreByStaff } from "@/lib/comments";
import { idOf, readJsonBody } from "@/lib/request-input";
import { MAX_WORKERS } from "@/lib/form-limits";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя.
import {
  BAD_REQUEST,
  CABINET_UNAVAILABLE,
  CLAIM_NOT_FOUND,
  COMMENT_NOT_FOUND,
  COMMENTS_UNAVAILABLE,
  EDIT_NOT_FOUND,
  LOGIN_REQUIRED,
  NEED_CARD_ID,
  NEED_COMMENT_ID,
  NOT_YOUR_CARD,
  NOT_YOUR_COMMENT,
  STAFF_ONLY,
  UNKNOWN_ACTION,
  WORKER_NOT_FOUND,
} from "@/lib/refusal-reasons";
import type { CabinetAnswer, DemandAnswer, EditAnswer } from "@/lib/cabinet-answer";
import { payloadInstance } from "@/lib/payload-instance";
import { readSession } from "@/lib/session";

// Действия кабинета. Владелец: card (правка своей карточки), seen/done (вызов),
// comment_demand (требование удалить комментарий о своей карточке).
// Персонал: approve/reject (заявка на владение — после звонка по номеру),
// edit_approve/edit_reject (новый номер к существующей организации — тоже после звонка),
// comment_hide/comment_restore (комментарий на проверке).
// Право — сессия; чья именно — проверяется в lib/market.ts по owner_id, не здесь.

export const dynamic = "force-dynamic";

/**
 * Ответ — ФОРМОЙ владельца (`lib/cabinet-answer.ts`).
 *
 * ⚠️ Это единственное место, где тело ответа кладётся в JSON, и раньше его не было вовсе:
 * девять тел собирались прямо в роуте (`NextResponse.json({…})`), а `json()` принимает
 * `any` — то есть TypeScript эти тела НЕ проверял, — а браузер читал поля по ИМЕНАМ и
 * приводил их к СВОЕЙ форме (`r.body as { result?: string }`). Ровно тот класс, что закрыт
 * гейтом `check:brain` §5.45 для остальных контрактов.
 *
 * ⚠️ Место осталось ОДНО, а форм стало три: общая (`CabinetAnswer`), приёмки (`EditAnswer`) и
 * требования (`DemandAnswer`). Тело кладёт в JSON `toJson`, а у каждой формы — свой
 * ИМЕНОВАННЫЙ помощник: иначе ответ приёмки можно было бы собрать общим помощником с
 * исходом требования — и браузер нарисовал бы «добавлено в карточку».
 */
const toJson = (b: CabinetAnswer | EditAnswer | DemandAnswer): NextResponse => NextResponse.json(b);

/**
 * Ответ БЕЗ исхода — общей формой (`CabinetAnswer`).
 */
const answer = (a: CabinetAnswer): NextResponse => toJson(a);

/**
 * Ответ с исходом ПРИЁМКИ — формой приёмки (`EditAnswer`, `lib/cabinet-answer.ts`).
 *
 * ⚠️ Зачем отдельная форма, если эндпоинт один. У трёх действий с исходом наборы исходов
 * РАЗНЫЕ, и общий ответ позволял положить в приёмку исход требования (`hidden`, `removed`) —
 * а браузер на таком значении рисовал «добавлено в карточку», то есть врал о действии
 * персонала. Теперь форма приёмки и форма требования разные, и сервер не может положить
 * чужой исход: TypeScript проверяет тело против той формы, которую читает браузер.
 */
const editAnswer = (a: EditAnswer): NextResponse => toJson(a);

/**
 * Ответ с исходом ТРЕБОВАНИЯ — формой требования (`DemandAnswer`, `lib/cabinet-answer.ts`).
 */
const demandAnswer = (a: DemandAnswer): NextResponse => toJson(a);

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.id` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);
  if (!(await marketReady())) return refusalOf(CABINET_UNAVAILABLE);

  // ⚠️ Экземпляр Payload — у владельца (`payloadInstance`, `lib/payload-instance.ts`): правило
  // было написано в семнадцати местах, и здесь оно было своим.
  const payload = await payloadInstance();
  // ⚠️ «Кто пришёл» — тоже у владельца (`readSession`, `lib/session.ts`): правило было написано
  // в десяти местах. Политика СТРОГАЯ: ошибка чтения сессии уходит наверх (пятисотка), а не
  // «нужно войти» — как и раньше в этом роуте.
  const user = await readSession(payload, request.headers);
  if (!user) return refusalOf(LOGIN_REQUIRED);
  const userId = Number(user.id);
  const id = idOf(body.id);

  switch (body.action) {
    case "card": {
      if (id === null) return refusalOf(NEED_CARD_ID);
      const patch: CardPatch = {
        description: typeof body.description === "string" ? body.description : undefined,
        address: typeof body.address === "string" ? body.address : undefined,
        hours: typeof body.hours === "string" ? body.hours : undefined,
        prices: Array.isArray(body.prices)
          ? (body.prices as { label?: unknown; value?: unknown }[]).map((p) => ({
              label: typeof p?.label === "string" ? p.label : "",
              value: typeof p?.value === "string" ? p.value : "",
            }))
          : undefined,
      };
      const r = await updateOwnCard(payload, userId, id, patch);
      if (!r.ok) return refusalOf(NOT_YOUR_CARD);
      // ⚠️ Ответ говорит, что СОХРАНИЛОСЬ: правило «какая строка считается ценой» отбрасывает
      // строку без заполненной части (у карточки оба поля обязательны), и прежде владелец
      // видел «Сохранено» при пропавших ценах. Теперь сервер возвращает, что сохранил и
      // сколько строк отбросил, а форма приводит свой список к этому ответу.
      return answer({ ok: true, prices: r.prices, dropped: r.dropped, incomplete: r.incomplete });
    }
    case "seen":
    case "done": {
      if (id === null) return refusal("Нужен id вызова.");
      const ok = await markRequest(payload, userId, id, body.action);
      return ok ? answer({ ok: true }) : refusal("Вызов не найден.", 404);
    }
    case "worker_add":
    case "worker_remove": {
      if (id === null) return refusalOf(NEED_CARD_ID);
      // ⚠️ «Моя ли карточка?» решает ПРАВИЛО владельца (`ownsEntry` → `isOwnCard`,
      // `lib/entry-owner.ts`), а не список. Раньше здесь читался весь список «моих
      // карточек» (`ownedEntries`) и сравнивался он сам: то есть один вопрос получал два
      // ответа, а вопрос про ОДНУ карточку стоил чтения ВСЕХ карточек владельца.
      if (!(await ownsEntry(payload, userId, id))) return refusalOf(NOT_YOUR_CARD);
      if (body.action === "worker_add") {
        const w = await addWorker(id, typeof body.name === "string" ? body.name : "");
        // ⚠️ Потолок работников — общим правилом (`MAX_WORKERS`, `lib/form-limits.ts`).
        // Здесь стояло число словами: «не больше 30 работников». Стоило потолку сдвинуться —
        // и персоналу показывали бы неверное правило, то есть человек получил бы отказ по
        // правилу, которого нет.
        return w ? answer({ ok: true, worker: w }) : refusal(`Имя от 2 символов, не больше ${MAX_WORKERS} работников.`);
      }
      // ⚠️ Идентификатор работника проверяется по форме, а не «как придёт». Нецелое
      // значение в `integer`-параметре — это ошибка разбора базы («неверный синтаксис для
      // типа integer: "NaN"»), а не «такого работника нет». Раньше здесь стоял `NaN` для
      // любого не-числа, и запрос падал необработанно: вместо 404 человек получал 500.
      const workerId = idOf(body.workerId);
      if (workerId === null) {
        return refusalOf(WORKER_NOT_FOUND);
      }
      const ok = await removeWorker(id, workerId);
      return ok ? answer({ ok: true }) : refusalOf(WORKER_NOT_FOUND);
    }
    case "approve":
    case "reject": {
      if (user.role !== "superadmin") return refusalOf(STAFF_ONLY);
      if (id === null) return refusal("Нужен id заявки.");
      if (body.action === "reject") {
        const done = await rejectClaim(id);
        return done ? answer({ ok: true }) : refusalOf(CLAIM_NOT_FOUND);
      }
      // Четыре исхода, и их нельзя сливать в один: «не найдена» — это пустая очередь,
      // «у карточки уже есть владелец» — это отказ по существу, и сказать «заявка не
      // найдена» значило бы отправить персонала искать несуществующее, а «запись удалена»
      // — это запись справочника, которой больше нет.
      const r = await approveClaim(payload, id);
      if (r === "no_claim") return refusalOf(CLAIM_NOT_FOUND);
      if (r === "taken") {
        return refusal("У этой карточки уже есть владелец — заявку подтвердить нельзя.", 409);
      }
      // Запись справочника удалена, а заявка на неё осталась (внешнего ключа нет).
      // Отдельный исход: иначе персонал увидел бы 500 и подумал, что сайт сломан.
      if (r === "gone") {
        return refusal("Запись справочника удалена — заявка погашена.", 409);
      }
      return answer({ ok: true });
    }
    case "edit_approve":
    case "edit_reject": {
      if (user.role !== "superadmin") return refusalOf(STAFF_ONLY);
      if (id === null) return refusal("Нужен id правки.");
      if (!(await entryEditsReady())) return refusal("Очередь правок пока недоступна.", 503);
      if (body.action === "edit_reject") {
        return (await rejectEntryEdit(id))
          ? editAnswer({ ok: true, result: "rejected" })
          : refusalOf(EDIT_NOT_FOUND);
      }
      const r = await approveEntryEdit(payload, id);
      if (r === "not_found") return refusalOf(EDIT_NOT_FOUND);
      if (r === "full") {
        return refusal(`У карточки уже ${MAX_PHONES_PER_ENTRY} номеров — поправьте её в админке.`, 409);
      }
      return editAnswer({ ok: true, result: r });
    }
    case "comment_hide":
    case "comment_restore": {
      if (user.role !== "superadmin") return refusalOf(STAFF_ONLY);
      if (id === null) return refusalOf(NEED_COMMENT_ID);
      if (!(await commentsReady())) return refusalOf(COMMENTS_UNAVAILABLE);
      const ok = body.action === "comment_hide" ? await hideByStaff(id) : await restoreByStaff(id);
      return ok ? answer({ ok: true }) : refusalOf(COMMENT_NOT_FOUND);
    }
    case "comment_demand": {
      // Требование — владельцу карточки, и только о своей: сверка по owner_id, как у
      // остальных действий владельца. Исход возвращается всегда, а не молчаливое ok.
      if (id === null) return refusalOf(NEED_COMMENT_ID);
      if (!(await commentsReady())) return refusalOf(COMMENTS_UNAVAILABLE);
      // ⚠️ Вопрос «моя ли карточка?» решает ПРАВИЛО владельца (`ownsEntry` →
      // `isOwnCard`, `lib/entry-owner.ts`). Раньше кабинет отвечал на него СПИСКОМ своих
      // карточек и сравнивал сам, а правило имело два ответа: список здесь и сравнение
      // владельца у владельца правила.
      //
      // ⚠️ Различие двух отказов сохранено: у человека вообще нет карточек — это не то
      // же, что «комментарий не о вашей карточке». Список читается ТОЛЬКО ради слов и
      // ТОЛЬКО в пути отказа: решение принимает правило выше.
      const refuse = async (): Promise<NextResponse> => {
        const mine = await ownedEntries(payload, userId);
        return mine.length === 0
          ? refusal("У вас нет карточек.", 403)
          : refusalOf(NOT_YOUR_COMMENT);
      };
      const entryId = await commentEntryId(id);
      if (entryId === null) return refuse();
      if (!(await ownsEntry(payload, userId, entryId))) return refuse();
      const r = await demandByOwner(entryId, id);
      return r === "not_found"
        ? refusalOf(NOT_YOUR_COMMENT)
        : demandAnswer({ ok: true, result: r });
    }
    default:
      return refusalOf(UNKNOWN_ACTION);
  }
}
