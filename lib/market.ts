// Кабинеты бизнесов — спринт 8: заявка на владение, карточка, вызовы с адресом.
//
// Право на карточку живёт в одном месте — entries.owner_id — и ставится только персоналом
// после подтверждения звонком. Всё, что делает владелец (правка карточки, вызовы), сверяет
// owner_id с его сессией здесь, а не в правах коллекции: коллекция для посетителей закрыта
// на запись целиком.

import { cache } from "react";
import type { Pool } from "pg";
import type { Payload } from "payload";
import { trackPool } from "./track-db.ts";
import { relationsReady } from "./schema-ready.ts";
import { textOf, isDbInt } from "./request-input.ts";
import { isOwnCard } from "./entry-owner.ts";
import { readAll, readByIds } from "./payload-read.ts";
import { readAllRows } from "./sql-read.ts";
import { payloadInstance } from "./payload-instance.ts";
import { readEntryForStaff } from "./entry-read.ts";
import { takeAdvisoryLock } from "./advisory-lock.ts";
import {
  MAX_ADDRESS,
  MAX_DESCRIPTION,
  MAX_HOURS,
  MAX_PRICE_LABEL,
  MAX_PRICE_VALUE,
  MAX_PRICES,
} from "./form-limits.ts";
import type { Entry } from "../payload-types.ts";
// ⚠️ Сроки заявки и вызова — у владельца сроков (`lib/retention-limits.ts`): их называет
// человек («через 30 дней вызов удалится», «заявка живёт 30 дней»), и число обязано совпадать
// с тем, по которому регламент чистит таблицу.
import { CLAIM_GRACE_DAYS, REQUEST_RETENTION_DAYS } from "./retention-limits.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { daysBefore, deleteOlderThan } from "./retention-cut.ts";

// --- заявки ------------------------------------------------------------------------
//
// Статусы: 0 — ждёт звонка персонала, 1 — подтверждена, 2 — отклонена персоналом,
// 3 — истекла без ответа.
//
// Тройка заведена отдельной, а не сведена к двойке намеренно: «отклонена» означает решение
// человека, и автомат, ставящий её по таймеру, задним числом припишет персоналу отказ,
// которого тот не выносил. Разница видна и заявителю: отклонённую заявку повторять
// бессмысленно, истёкшую — можно и нужно.

export type Claim = {
  id: number;
  entryId: number;
  entryName: string;
  entryPhones: string[];
  userId: number;
  userLabel: string;
  at: string;
};

/**
 * Ответ `POST /api/claim` — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true, status }` по памяти
 * (`NextResponse.json()` принимает `any` — то есть TypeScript тело НЕ проверял), а браузер
 * (`components/EntryActions.tsx`) читал поле по КОПИИ формы — `r.body as { status?: number }`.
 *
 * ⚠️ Чем это грозит. Копия формы — это ровно тот класс, что линза называет «правка в одном
 * месте ничего не скажет остальным», только формой: сервер переименует `status` или пришлёт
 * не-число — и копия об этом не знает. А страховка потребителя (`typeof j.status === "number"`
 * → иначе 0) превращает разрыв контракта в ЛОЖЬ: 0 — это «заявка отправлена — мы позвоним
 * подтвердить», то есть ровно тот ответ, который человек, чью заявку отклонили, видеть не
 * должен (см. `ClaimOutcome` ниже).
 *
 * Теперь форма одна и здесь, и роут её НАЗЫВАЕТ: тело собирается через форму, и TypeScript
 * проверяет его по форме, которую сервер шлёт на самом деле.
 */
export type ClaimAnswer = {
  /** Успех. */
  ok: true;
  /** Статус заявки сейчас: 0 ждёт звонка, 1 подтверждена, 2 отклонена, 3 истекла. */
  status: number;
};

/**
 * Ответ `POST /api/order` — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Формы ответа не было нигде, и в теле был МЁРТВЫЙ ПОЛЕ: `id` номера вызова. Читателей у
 * него не было ни одного (проверено поиском по всем файлам: `/api/order` зовёт только
 * `components/EntryActions.tsx`, а тот читает лишь `ok`/`error`), — а держать поле, которое
 * никто не читает, значит читать его как часть контракта. Тот же довод, что и у поля `state`
 * в ответе `/api/claim`: поле убрано, тело ответа — `{ ok: true }`.
 */
export type OrderAnswer = {
  /** Успех. */
  ok: true;
};

/**
 * Итог подачи заявки: переоткрыл ли этот вызов заявку и каков её статус СЕЙЧАС.
 *
 * ⚠️ Статус — не украшение, а то, что должен знать человек. Кнопка «Это мой бизнес»
 * видна, пока заявки нет или она истекла (статус 3). Но между открытием страницы и
 * нажатием персонал мог заявку ОТКЛОНИТЬ (статус 2) или ПОДТВЕРДИТЬ (статус 1) — и
 * тогда кнопка ничего не создаёт: `ON CONFLICT … DO UPDATE … WHERE status = 3` не
 * срабатывает, и строка остаётся прежней.
 *
 * Прежде модуль отдавал только «created» / «exists», и различение это ПРОЧИТЫВАЛ, а
 * ответа «какой статус у заявки» не было вовсе: клиент рисовал «заявка отправлена —
 * мы позвоним подтвердить» по любому ответу. То есть человек, чью заявку отклонили,
 * ждал звонка, которого не будет, — а интерфейс говорил, что всё в порядке. Замерено
 * на живой базе: сервер отвечает «exists», в базе `status = 2`, на экране «заявка
 * отправлена» (docs/sessions/2026-12-03-maintenance-1104.md).
 */
export type ClaimOutcome = {
  /** Переоткрыл ли этот вызов заявку (истёкшую) или строка осталась прежней. */
  state: "created" | "exists";
  /** Статус заявки сейчас: 0 ждёт звонка, 1 подтверждена, 2 отклонена, 3 истекла. */
  status: number;
};

export async function createClaim(entryId: number, userId: number): Promise<ClaimOutcome> {
  // Истёкшую заявку тот же человек может подать заново: `UNIQUE (entry_id, user_id)` иначе
  // запер бы его навсегда из-за того, что персонал однажды не дошёл до звонка. Отклонённую
  // (status = 2) не переоткрываем — это решение человека, и обходить его кнопкой нельзя.
  //
  // ⚠️ `RETURNING status` — чтобы узнать состояние заявки из ТОЙ ЖЕ строки, что мы только
  // что записали. Строка возвращается ровно тогда, когда вызов её переоткрыл (или создал):
  // при конфликте с непроходным `WHERE` PostgreSQL не возвращает ничего.
  const r = await trackPool().query<{ status: number }>(
    `INSERT INTO market.claim (entry_id, user_id) VALUES ($1, $2)
     ON CONFLICT (entry_id, user_id) DO UPDATE
        SET status = 0, at = now()
      WHERE market.claim.status = 3
     RETURNING status`,
    [entryId, userId],
  );
  if (r.rows[0]) return { state: "created", status: r.rows[0].status };
  // Строка есть, и переоткрыть её нельзя (статус 0, 1 или 2) — говорим правду о её статусе.
  const cur = await trackPool().query<{ status: number }>(
    `SELECT status FROM market.claim WHERE entry_id = $1 AND user_id = $2`,
    [entryId, userId],
  );
  return { state: "exists", status: cur.rows[0]?.status ?? 0 };
}

/**
 * Погасить заявки, до которых персонал не дошёл за срок. Идемпотентно.
 *
 * Заявка не удаляется, а помечается истёкшей: заявитель должен увидеть, что произошло, и
 * иметь возможность подать её снова, а персонал — что до неё не дошли руки.
 */
export async function expireStaleClaims(
  pool = trackPool(),
  days: number = CLAIM_GRACE_DAYS,
): Promise<number> {
  const r = await pool.query(
    `UPDATE market.claim SET status = 3
      WHERE status = 0 AND at < now() - ($1 || ' days')::interval`,
    [String(days)],
  );
  return r.rowCount ?? 0;
}

export async function myClaims(userId: number): Promise<Map<number, number>> {
  const { rows } = await trackPool().query<{ entry_id: number; status: number }>(
    `SELECT entry_id, status FROM market.claim WHERE user_id = $1`, [userId],
  );
  return new Map(rows.map((r) => [r.entry_id, r.status]));
}

/** Персоналу: заявки, ждущие звонка. Имена и телефоны — из Payload, чтобы не дублировать. */
export async function pendingClaims(payload: Payload): Promise<Claim[]> {
  const { rows } = await trackPool().query<{ id: number; entry_id: number; user_id: number; at: Date }>(
    `SELECT id, entry_id, user_id, at FROM market.claim WHERE status = 0 ORDER BY at`,
  );
  if (rows.length === 0) return [];
  // ⚠️ Чтение — ЦЕЛИКОМ (`readByIds`, `lib/payload-read.ts`), а не «первые 200».
  //
  // Раньше здесь стояло `payload.find({ where: { id: { in: … } }, limit: 200 })`, а выборка
  // заявок шла БЕЗ предела. То есть строк в очереди могло быть сколько угодно, а имена и
  // телефоны читались только у первых двухсот записей. Остальные показывались персоналу
  // как «#<id> (запись удалена)» и БЕЗ номера — то есть живая запись объявлялась удалённой,
  // и позвонить по ней было нельзя. Ровно та ложь, ради которой в проекте заведено правило
  // «записи нет» и «прочитать не удалось» — разные вещи (`lib/entry-read.ts`).
  //
  // ⚠️ И потолок выборки — у самой выборки, а не у чтения. Пока он не задан, очередь
  // показывается вся: сколько её наберётся — дело персонала, а не числа в коде.
  const entries = await readByIds<Entry>(payload, "entries", rows.map((r) => r.entry_id), {
    depth: 0, overrideAccess: true,
  });
  const users = await readByIds<{ id: number; name?: string | null; username?: string | null }>(
    payload,
    "users",
    rows.map((r) => r.user_id),
    { depth: 0, overrideAccess: true },
  );
  const e = new Map(entries.map((d) => [d.id, d]));
  const u = new Map(users.map((d) => [d.id, d]));
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    entryName: e.get(r.entry_id)?.name ?? `#${r.entry_id} (запись удалена)`,
    entryPhones: (e.get(r.entry_id)?.phones ?? []).map((p) => p.number),
    userId: r.user_id,
    userLabel: u.get(r.user_id)?.name?.trim() || u.get(r.user_id)?.username || `#${r.user_id}`,
    at: r.at.toISOString(),
  }));
}

/**
 * Ключ advisory-замка карточки для подтверждения заявки.
 *
 * ⚠️ Зачем отдельная функция, а не строка в запросе. Замок — часть ПРАВИЛА «у карточки
 * ровно один владелец», и правило проверяется гейтом (`check:track`), а гейт должен держать
 * тот же ключ, что и модуль. Тот же приём, что у `workerLockKey` в `lib/ratings.ts`.
 */
export function claimLockKey(entryId: number): string {
  return `claim:${entryId}`;
}

/**
 * Персонал подтвердил звонком: владелец записывается в карточку, остальные заявки на неё гаснут.
 *
 * ⚠️ Порядок операций здесь и порядок в `lib/entry-edits.ts` — противоположны не случайно.
 * Раньше заявка помечалась подтверждённой ПЕРВОЙ, а владелец записывался вторым; при падении
 * `payload.update` посетитель видел «ваша карточка», владельца у карточки не было, и заявка
 * навсегда выпадала из очереди (`pendingClaims` берёт `status = 0`, ретеншн сносит по сроку).
 * Ровно тот вывод, который сам проект записал для очереди правок: «запись идёт ДО пометки».
 *
 * ⚠️ Второе: подтверждение не должно перетирать чужого владельца. Гейт «у карточки ещё нет
 * владельца» стоит в точке ПОДАЧИ заявки (`app/(app)/api/claim/route.ts`), а не в точке
 * решения; владельца могли поставить руками в админке или перенести при привязке ЕСА. Теперь
 * сверка есть и здесь, а конфликт решается отказом, а не тихим переносом кабинета и
 * работников от прежнего владельца к новому.
 *
 * ⚠️ Третье: заявка может вести на УДАЛЁННУЮ запись справочника — внешнего ключа на
 * `public.entries` у `market.claim` нет намеренно (сироты подметает регламент), а персонал
 * видит такую заявку в очереди как «#<id>». Раньше чтение записи отдавало пустой список,
 * проверка владельца проходила, и `payload.update` бросал `NotFound` необработанно:
 * персонал получал 500 вместо ответа. Теперь исход отдельный — «запись удалена», — и заявка
 * гаснет автоматом (статус 3), а не отказом персонала: человек, который её подавал, не
 * выносил решения, и приписывать ему отказ нельзя. Ровно так же ведёт себя очередь правок
 * (`lib/entry-edits.ts`, `approveEntryEdit`).
 *
 * ⚠️ Четвёртое, и это меняет поведение гонки, а не одиночного запроса. Проверка «у карточки
 * уже есть владелец» и запись владельца — разные шаги, и между ними было окно, в котором
 * ДВА параллельных подтверждения (два персонала, две заявки на одну карточку) видели одно и
 * то же пустое место — и оба писали владельца. Второй перетирал первого, а вместе с
 * владельцем уезжал кабинет: работники и право заводить работников. Обещание выше —
 * «конфликт решается отказом, а не тихим переносом кабинета» — не выполнялось.
 *
 * Теперь проверка и запись идут под advisory-замком карточки, а владелец ПЕРЕЧИТЫВАЕТСЯ под
 * этим замком. Второй подтверждающий дождался бы первого, увидел бы владельца и получил
 * отказ — ровно то, что обещает текст выше. Одиночный запрос ведёт себя как прежде.
 *
 * ⚠️ Пятое, и того же класса: advisory-замок карточки держит ДВЕ приёмки одной карточки, а
 * решение по самой заявке он не держит — `rejectClaim` (персонал) и `expireStaleClaims`
 * (регламент) правят строку заявки напрямую.
 *
 * Что из этого получалось. Заявка читалась ДО транзакции, а пометка в конце шла без
 * условия `status = 0` — то есть решение заявки переписывалось ВХОДЯЩИМ. Между чтением и
 * записью заявку успевали отклонить (персонал) или погасить как просроченную (регламент), и
 * тогда подтверждение всё равно выдавало кабинет: владелец записывался, а статус заявки
 * снова становился «подтверждена» — то есть отказ персонала затирался, и человек узнавал о
 * нём только из того, что карточка оказалась не его.
 *
 * Теперь строка заявки блокируется (`FOR UPDATE`) перед записью владельца, а пометка идёт с тем
 * же условием `status = 0`. Отказ или погашение, пришедшие следом, упираются в блокировку и
 * после нашего COMMIT отпадают: строка уже не `status = 0`, и `WHERE` их обновления не
 * срабатывает. Поведение одиночного запроса прежнее.
 *
 * ⚠️ Шестое, и это про чтение, а не про запись. Запись читается ПРАВИЛОМ
 * (`readEntryForStaff`, `lib/entry-read.ts`): «записи нет» и «прочитать не удалось» — это
 * разные вещи, и различие получается само собой (см. модуль-владелец). Раньше здесь стоял
 * собственный `payload.find`, а в двух других местах — `findByID` с `.catch(() => null)`,
 * и ошибка чтения в одном из них выдавалась за «запись удалена». Теперь правило одно и у
 * владельца, а потребители берут канонический экземпляр.
 */
export async function approveClaim(
  payload: Payload,
  claimId: number,
): Promise<"ok" | "no_claim" | "taken" | "gone"> {
  const pool = trackPool();
  // Кто и на что претендует — читаем, не меняя статус. По этой строке мы узнаём карточку,
  // к которой относится advisory-замок; решение по самой заявке проверяется НИЖЕ, под
  // блокировкой её строки.
  const { rows: [claim] } = await pool.query<{ entry_id: number; user_id: number }>(
    `SELECT entry_id, user_id FROM market.claim WHERE id = $1 AND status = 0`, [claimId],
  );
  if (!claim) return "no_claim";

  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Замок ждёт только эту карточку: разные карточки и разные заявки не мешают друг другу.
    await takeAdvisoryLock(c, claimLockKey(claim.entry_id));

    const current = await readEntryForStaff(payload, claim.entry_id);
    // Записи нет — подтверждать нечего. Гасим заявку автоматом (3 = истекла, а не отказ
    // персонала) и отвечаем словами.
    if (!current) {
      await c.query(`UPDATE market.claim SET status = 3 WHERE id = $1 AND status = 0`, [claimId]);
      await c.query("COMMIT");
      return "gone";
    }
    // Владелец перечитывается ПОД замком: пока он не записан, карточку занимает другой.
    if (current.owner) {
      await c.query("ROLLBACK");
      return "taken";
    }

    // ⚠️ Строка заявки блокируется ЗДЕСЬ — перед самой записью владельца.
    //
    // Порядок важен, и он не тот, что кажется очевидным. Проверка «у карточки уже есть
    // владелец» стоит ПЕРЕД блокировкой строки: если подтверждение второй заявки на эту же
    // карточку дождётся первого, оно обязано ответить «у карточки уже есть владелец», а не
    // «заявка не найдена» — так обещает текст модуля, и этого ждёт персонал.
    //
    // Блокировка строки берётся после advisory-замка карточки, а не перед ним: иначе две
    // приёмки разных заявок одной карточки встали бы друг другу в deadlock — первая держала
    // бы блокировку своей строки и ждала advisory-замок, вторая наоборот.
    const { rows: [fresh] } = await c.query<{ status: number }>(
      `SELECT status FROM market.claim WHERE id = $1 FOR UPDATE`, [claimId],
    );
    // Заявку отклонил персонал или погасил регламент, пока мы ждали. Кабинет не выдаём:
    // отказ персонала — это решение, и переписывать его подтверждением нельзя.
    if (!fresh || fresh.status !== 0) {
      await c.query("ROLLBACK");
      return "no_claim";
    }

    // Запись идёт первой: если она падает, заявка остаётся в очереди и её можно подтвердить
    // повторно. Обратный порядок терял заявку навсегда.
    await payload.update({
      collection: "entries", id: claim.entry_id, data: { owner: claim.user_id }, overrideAccess: true,
    });
    // ⚠️ Пометка — с тем же условием, что и решение: строка заявки заблокирована нами и
    // прочитана как `status = 0` в этой же транзакции, то есть попасть обязана ровно одна
    // строка. Без `AND status = 0` отказ персонала (`rejectClaim`) или погашение регламента
    // (`expireStaleClaims`) могли переписать решение заявки ВХОДЯЩИМ, то есть отказ
    // персонала затирался подтверждением — а вместе с ним уходил бы кабинет.
    const marked = await c.query(
      `UPDATE market.claim SET status = 1 WHERE id = $1 AND status = 0`, [claimId],
    );
    if ((marked.rowCount ?? 0) === 0) {
      await c.query("ROLLBACK");
      throw new Error(`заявка ${claimId}: решение не записалось — строка изменилась под блокировкой`);
    }
    await c.query(`UPDATE market.claim SET status = 2 WHERE entry_id = $1 AND status = 0`, [claim.entry_id]);
    await c.query("COMMIT");
    return "ok";
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function rejectClaim(claimId: number): Promise<boolean> {
  const r = await trackPool().query(`UPDATE market.claim SET status = 2 WHERE id = $1 AND status = 0`, [claimId]);
  return (r.rowCount ?? 0) > 0;
}

// --- карточка владельца ---------------------------------------------------------------

export async function ownedEntries(payload: Payload, userId: number): Promise<Entry[]> {
  // ⚠️ Чтение — ЦЕЛИКОМ (`readAll`, `lib/payload-read.ts`), а не «первые 50».
  //
  // Раньше здесь стояло `limit: 50`, и это означало, что владелец с пятьюдесятью одной
  // карточкой терял её во ВСЕХ списках сразу: вызовы по ней не приходили, комментарии о
  // ней не показывались, рейтинг не считался, а права на неё («это ваша карточка?») отвечали
  // отказом. При этом ПРАВКУ самой карточки он мог — потому «моя ли карточка»
  // (`lib/entry-owner.ts`) отвечает по одной карточке, а не по списку. Один вопрос — два
  // ответа, и владелец терял свою карточку молча.
  //
  // Границы здесь нет намеренно: сколько у человека карточек — свойство данных, а не
  // число в коде. Потолок на такой список означал бы, что часть СВОИХ карточек владельцу
  // не принадлежит, и чем он больше — тем больше карточек пропадает.
  return readAll<Entry>(payload, "entries", { owner: { equals: userId } }, {
    depth: 0, sort: "name", overrideAccess: true,
  });
}

/**
 * «Моя ли карточка?» — по идентификатору КАРТОЧКИ, а не по списку.
 *
 * ⚠️ Правило одно и у владельца (`isOwnCard`, `lib/entry-owner.ts`), и здесь оно
 * ПРИМЕНЯЕТСЯ, а не решается заново.
 *
 * ⚠️ Что было. Кабинет отвечал на этот вопрос СПИСКОМ своих карточек: он читал
 * `ownedEntries` целиком и сравнивал сам. То есть один вопрос («моя ли карточка с таким
 * id?») получал два ответа — сравнение владельца у владельца правила (`isOwnCard`) и
 * выборка по базе у кабинета, — а вопрос про ОДНУ карточку стоил чтения ВСЕХ карточек
 * владельца. Список тянут ради одной проверки, и правка правила в одном месте ничего бы
 * не сказала другому.
 *
 * ⚠️ Форма ответа не изменилась: и старая, и новая отвечают «да» и «нет» про одну и ту же
 * карточку. Разница — в том, КТО решает, и в том, сколько приходится прочитать.
 */
export async function ownsEntry(
  payload: Payload,
  userId: number,
  entryId: number,
): Promise<boolean> {
  // Запись читается ПРАВИЛОМ (`readEntryForStaff`, `lib/entry-read.ts`): «записи нет» —
  // это `null`, а ошибка чтения уходит наверх исключением и не превращается в «не моя».
  const cur = await readEntryForStaff(payload, entryId);
  return cur !== null && isOwnCard(cur.owner, userId);
}

/**
 * Строка цены карточки — ОДИН экземпляр формы на продукт.
 *
 * ⚠️ Пока форма строки цены была написана в ТРЁХ местах: у модуля (`CardPatch.prices`,
 * `CardSave.prices`, `normalizePrices` — все три раза `{ label: string; value: string }[]`),
 * у формы ответа (`lib/cabinet-answer.ts`) и в КОМПОНЕНТЕ (`components/CabinetOwner.tsx` —
 * `type PriceRow = { label: string; value: string }`). То есть одно и то же правило — «из чего
 * состоит цена» — было написано трижды, и правка одной копии ничего не сказала бы остальным:
 * сервер отбросил бы строку по форме, а форма показала бы по другой.
 *
 * Теперь строка цены объявлена один раз, здесь, — у владельца цен карточки, — и берётся
 * оттуда и модулем, и формой ответа, и формой в браузере.
 */
export type PriceRow = {
  /** Название цены — например, «по городу». */
  label: string;
  /** Значение цены — например, «от 100 ₽». */
  value: string;
};

export type CardPatch = {
  description?: string;
  address?: string;
  hours?: string;
  prices?: PriceRow[];
};

/**
 * Итог правки карточки: что сохранилось и что сервер отбросил.
 *
 * ⚠️ Зачем итог, а не «да/нет». Правило «какая строка считается ценой» одно на продукт,
 * и оно отбрасывает строку, у которой не заполнена часть (у коллекции `entries` оба поля
 * обязательны, то есть такую цену сохранить НЕЛЬЗЯ). Прежде модуль возвращал только
 * «да/нет», а роут — только `{ ok: true }`, и клиент показывал «Сохранено».
 *
 * Чем это обернулось. Владелец нажимает «+ добавить цену», вписывает только «подъезд» (или
 * только «от 100 ₽»), жмёт «Сохранить» — и видит «Сохранено». Цены на карточке нет, и при
 * перезагрузке страницы её тоже нет: строка была отброшена молча. Ровно тот симптом,
 * который линза уже называла для потолка цен («владелец видел „Сохранено“ при пропавших
 * ценах»), но в другой двери — и закрыт он был для потолка, а не для неполной строки.
 *
 * Теперь сервер говорит, что сохранил и сколько строк отбросил, а клиент приводит свой
 * список к ответу сервера. Функциональность не убыла: неполная цена и раньше не
 * публиковалась — теперь об этом известно.
 */
export type CardSave =
  | {
      ok: true;
      /** Сохранённые цены; `null` — цены этим запросом не менялись. */
      prices: PriceRow[] | null;
      /** Сколько строк цен не сохранилось: без заполненной части или сверх потолка. */
      dropped: number;
      /** Из них — сколько без заполненной части (нет названия или нет значения). */
      incomplete: number;
    }
  | { ok: false };

/**
 * Правило «какая строка считается ценой» — общий примитив кабинета.
 *
 * ⚠️ Одно место, а не по строке в потребителе. Три шага, и порядок значим:
 *
 *   1. обрезка по границам (`MAX_PRICE_LABEL`, `MAX_PRICE_VALUE`) — те же числа, что стоят в
 *      форме кабинета, и правило одно на пару «сервер ↔ клиент»;
 *   2. строка без заполненной части — не цена (у коллекции оба поля обязательны);
 *   3. потолок `MAX_PRICES` — как и раньше, ПОСЛЕ отбрасывания неполных: иначе потолок
 *      съедал бы место пустым строкам.
 *
 * Считаются и отброшенные: `incomplete` — без части, `dropped` — все отброшенные (включая
 * те, что не поместились в потолок). Разные числа нужны, чтобы клиент сказал ЧЕГО не
 * хватило, а не «часть цен не сохранилась».
 */
function normalizePrices(rows: PriceRow[]): {
  prices: PriceRow[];
  incomplete: number;
  dropped: number;
} {
  const cut = rows.map((p) => ({
    label: textOf(p.label, MAX_PRICE_LABEL),
    value: textOf(p.value, MAX_PRICE_VALUE),
  }));
  const complete = cut.filter((p) => p.label && p.value);
  const prices = complete.slice(0, MAX_PRICES);
  const incomplete = cut.length - complete.length;
  return { prices, incomplete, dropped: incomplete + (complete.length - prices.length) };
}

/**
 * Правка карточки владельцем: только эти поля, только своя запись. Статус не трогается.
 *
 * ⚠️ «Только своя запись» — правило общее (`isOwnCard`, `lib/entry-owner.ts`), а не своя
 * копия сравнения: прежде здесь стояло `Number(cur.owner) !== userId`, то есть форма
 * значения (число или объект отношения) решалась здесь заново, а правка правила в
 * потребителе ничего бы не сказала этому месту.
 *
 * ⚠️ Запись читается ПРАВИЛОМ (`readEntryForStaff`, `lib/entry-read.ts`), и это меняет
 * ответ при сбое. Прежде здесь стояло `findByID(...).catch(() => null)`, и `.catch` ловил
 * НЕ «карточки нет», а ЛЮБУЮ ошибку чтения: оборвалось соединение с базой — и владелец
 * получал «Это не ваша карточка» (403). То есть интерфейс врал о причине, а его правка
 * молча терялась. Теперь ошибка чтения уходит наверх исключением, и человек видит честное
 * «Не сохранилось — попробуйте ещё раз» — а его карточка остаётся в том виде, в каком он
 * её оставил.
 */
export async function updateOwnCard(
  payload: Payload,
  userId: number,
  entryId: number,
  patch: CardPatch,
): Promise<CardSave> {
  const cur = await readEntryForStaff(payload, entryId);
  if (!cur || !isOwnCard(cur.owner, userId)) return { ok: false };
  // Правило обрезки текста — общее (`lib/request-input.ts`, `textOf`). Здесь оно нужно с
  // одним отличием: поле, которого нет, — это `undefined`, а не пустая строка, иначе
  // правка карточки затерла бы незатронутое поле пустым значением.
  const clean = (s: string | undefined, max: number) => (typeof s === "string" ? textOf(s, max) : undefined);
  // ⚠️ Границы полей и потолок цен — общими правилами (`lib/form-limits.ts`), а не числами
  // здесь: те же числа стоят в форме кабинета, и правило обязано быть одно. Правка одной
  // половины разъезжалась с другой молча — сервер обрезал, а форма показывала другое.
  const priced = patch.prices ? normalizePrices(patch.prices) : null;
  const prices = priced?.prices;
  await payload.update({
    collection: "entries",
    id: entryId,
    data: {
      ...(patch.description !== undefined ? { description: clean(patch.description, MAX_DESCRIPTION) } : {}),
      ...(patch.address !== undefined ? { address: clean(patch.address, MAX_ADDRESS) } : {}),
      ...(patch.hours !== undefined ? { hours: clean(patch.hours, MAX_HOURS) } : {}),
      ...(prices ? { prices } : {}),
    },
    overrideAccess: true,
  });
  return {
    ok: true,
    prices: prices ?? null,
    dropped: priced?.dropped ?? 0,
    incomplete: priced?.incomplete ?? 0,
  };
}

// --- вызовы -------------------------------------------------------------------------

export type OrderInput = {
  entryId: number;
  customerUserId: number | null;
  address: string;
  lat: number | null;
  lng: number | null;
  phone: string;
  note: string;
};

export async function createRequest(o: OrderInput): Promise<number> {
  const { rows: [r] } = await trackPool().query<{ id: number }>(
    `INSERT INTO market.request (entry_id, customer_user_id, address, lat, lng, phone, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [o.entryId, o.customerUserId, o.address, o.lat, o.lng, o.phone, o.note || null],
  );
  return r.id;
}

export type RequestRow = {
  id: number;
  entryId: number;
  address: string;
  lat: number | null;
  lng: number | null;
  phone: string;
  note: string | null;
  at: string;
  seenAt: string | null;
  doneAt: string | null;
};

/**
 * Вызовы владельца — ВСЕ, что пришли по его карточкам.
 *
 * ⚠️ Чтение — ЦЕЛИКОМ (`readAllRows`, `lib/sql-read.ts`): потолок чтения не должен решать,
 * какие данные увидит человек. Здесь стоял `LIMIT 100`, и обещание на экране («Вызовы
 * хранятся 30 дней», `components/CabinetOwner.tsx`) было ложью: вызов, который не попал в
 * сотню, владелец не видел — а значит, не мог отметить «видел» и не мог вернуться к нему.
 *
 * ⚠️ Счётчик непросмотренных вызовов в шапке (`unseenRequests`) считал ВСЕ — `count(*)` без
 * предела. То есть бейдж обещал «5 новых», а список мог не содержать ни одного из них, и
 * бейдж не уменьшался: отметить вызов, которого нет в списке, нечем.
 *
 * ⚠️ Порядок прежний — новые сверху. Ключ порядка — `id`, счётчик вставок: он растёт с каждой
 * новой строкой, и потому «новые сверху» остаётся тем же порядком, что и по времени
 * появления (`at` и `id` достаются строке при одной вставке). Ключом курсора взят `id`, а не
 * время: `Date` в браузере и в node — это МИЛЛИсекунды, а PostgreSQL хранит микросекунды, и
 * курсор по дате срезал бы строку на границе страницы (микросекунды терялись бы по дороге).
 */
export async function requestsForOwner(payload: Payload, userId: number): Promise<RequestRow[]> {
  const mine = await ownedEntries(payload, userId);
  if (mine.length === 0) return [];
  const rows = await readAllRows<{
    id: number; entry_id: number; address: string; lat: number | null; lng: number | null; phone: string;
    note: string | null; at: Date; seen_at: Date | null; done_at: Date | null;
  }>(
    trackPool(),
    (cursor) => ({
      text: `SELECT id, entry_id, address, lat, lng, phone, note, at, seen_at, done_at
               FROM market.request
              WHERE entry_id = ANY($1) AND ($2::int IS NULL OR id < $2)
              ORDER BY id DESC`,
      values: [mine.map((e) => e.id), cursor ? cursor[0] : null],
    }),
    (r) => [r.id],
  );
  return rows.map((r) => ({
    id: r.id, entryId: r.entry_id, address: r.address, lat: r.lat, lng: r.lng, phone: r.phone, note: r.note,
    at: r.at.toISOString(), seenAt: r.seen_at?.toISOString() ?? null, doneAt: r.done_at?.toISOString() ?? null,
  }));
}

/**
 * Число непросмотренных вызовов для шапки — одной строкой и без Payload в сигнатуре.
 *
 * Отдельная обёртка нужна из-за `cache()`: он ключуется по идентичности аргументов, а
 * экземпляр `payload` этому мешает. Здесь аргумент один — id человека, значит тулбар и
 * страница кабинета в одном рендере спросят базу ровно один раз. Готовность схемы
 * проверяется внутри: шапка не должна зависеть от того, доехала ли миграция спринта 8.
 */
export const unseenForUser = cache(async (userId: number): Promise<number> => {
  try {
    if (!(await marketReady())) return 0;
    return await unseenRequests(await payloadInstance(), userId);
  } catch {
    // Кабинет не обязателен для шапки: бейджа просто не будет.
    return 0;
  }
});

async function unseenRequests(payload: Payload, userId: number): Promise<number> {
  const mine = await ownedEntries(payload, userId);
  if (mine.length === 0) return 0;
  const { rows: [r] } = await trackPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM market.request WHERE entry_id = ANY($1) AND seen_at IS NULL`,
    [mine.map((e) => e.id)],
  );
  return r.n;
}

/**
 * Отметка о вызове: «видел» и «выполнен».
 *
 * ⚠️ Здесь был `UPDATE` с двумя одинаковыми колонками в `SET`. PostgreSQL на такое
 * отвечает отказом «multiple assignments to same column "seen_at"» (SQLSTATE 42601), то
 * есть не «ошибка запроса», а outright отказ: кнопка «видел» в кабинете владельца
 * роняла `UPDATE`, а клиент это молча проглатывал (`if (r.ok)` отбрасывал не-OK) — и
 * вызов навсегда оставался «новым». Проверка это поймала: `check:track`, секция «отметки
 * о вызовах», зовёт настоящий `markRequest`.
 *
 * Причина — не «случайно повторилось», а в том, что колонка подставлялась в `SET`
 * дважды: `SET ${col} = …, seen_at = …`, где `${col}` при `what = "seen"` и есть
 * `seen_at`. Теперь список колонок собирается ОДИН раз и без повторов, а «выполнен»
 * означает ещё и «видел» — как и было.
 *
 * ⚠️ Идентификатор проверяется ЗДЕСЬ, а не только в роуте, — по тому же правилу, что у
 * `removeWorker` и `rate`: модуль, который пишет в базу, не строит запрос из значения,
 * которое база не примет. `integer` в PostgreSQL — 32 бита со знаком, и значение вне
 * диапазона уронило бы запрос разбором параметра.
 */
export async function markRequest(payload: Payload, userId: number, requestId: number, what: "seen" | "done"): Promise<boolean> {
  if (!isDbInt(requestId)) return false;
  const mine = await ownedEntries(payload, userId);
  if (mine.length === 0) return false;
  // «Выполнен» означает и «видел»: вызов, который сделали, видел и владелец.
  const cols = what === "seen" ? ["seen_at"] : ["done_at", "seen_at"];
  const sets = cols.map((c) => `${c} = COALESCE(${c}, now())`).join(", ");
  const r = await trackPool().query(
    `UPDATE market.request SET ${sets}
      WHERE id = $1 AND entry_id = ANY($2)`,
    [requestId, mine.map((e) => e.id)],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Регламент: вызовы старше срока удаляются — телефон клиента не должен лежать вечно. */
export async function pruneRequests(pool: Pool, now = new Date()): Promise<number> {
  const { count } = await deleteOlderThan(
    pool,
    { table: "market.request", olderThan: "at" },
    daysBefore(now, REQUEST_RETENTION_DAYS),
  );
  return count;
}

export async function marketReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["market.request"]);
}
