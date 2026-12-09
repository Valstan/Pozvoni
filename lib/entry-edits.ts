// Приём предложений посетителей о номерах справочника.
//
// Два пути, и оба — здесь (решение владельца 2026-09-10):
//
//   • номер к организации, которая УЖЕ ЕСТЬ, — ложится в очередь правок и ждёт персонал;
//   • новая организация — запись справочника создаётся ЧЕРНОВИКОМ (`createSuggestedEntry`).
//
// Человек выбрал в форме уже существующую организацию и добавил ей номер. Номер не
// дописывается в карточку сразу: правило владельца 2026-08-29 — наружу уходит только
// проверенное, а дописать номер по анонимному запросу значит опубликовать непроверенный.
// Номер ложится сюда и ждёт персонал, который принимает его одной кнопкой в /kabinet.
//
// ⚠️ Почему модуль один, а не два. Оба пути — это одно и то же предложение посетителя, и
// оба кончаются «наружу уходит только проверенное». Второй путь (новая организация) раньше
// жил в роуте `/api/suggest` — и правило «предложение никогда не публикуется само» стояло
// там одной строкой `status: "draft"`, которую можно было переписать (см. `SUGGESTION_STATUS`).
//
// Разбор решений — docs/DIRECTORY_EDITS.md. DDL — lib/market-ddl.ts.

import type { Pool } from "pg";
import type { Payload } from "payload";
import { trackPool } from "./track-db.ts";
import { relationsReady } from "./schema-ready.ts";
import { phoneKey, phoneAccepted, MIN_DIGITS_PUBLISH } from "./phone-key.ts";
// ⚠️ Ключи номеров карточки — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`): правило «есть ли такой
// номер у карточки» было написано здесь шестым экземпляром (своим поиском по полям), — и
// гейт о нём не знал. Поведение прежнее: «номер уже в карточке» — то же самое.
import { cardPhoneKeys } from "./entry-phones.ts";
import { textOf } from "./request-input.ts";
import { readByIds } from "./payload-read.ts";
import { readEntryForStaff } from "./entry-read.ts";
import { takeAdvisoryLock } from "./advisory-lock.ts";
import { MAX_NOTE, MAX_PHONE } from "./form-limits.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { daysBefore, deleteOlderThan } from "./retention-cut.ts";
import type { EntryCategory } from "./sites.ts";
import type { Entry } from "../payload-types.ts";

/** Сколько правка ждёт персонал, прежде чем погаснуть автоматом. */
export const EDIT_GRACE_DAYS = 60;
/** Сколько решённая правка хранится ради истории, прежде чем удалиться. */
export const EDIT_RETENTION_DAYS = 90;
/**
 * Потолок номеров у одной карточки при приёмке. Не ради базы — ради человека: карточка с
 * двадцатью номерами уже не справочник, а свалка, и такое место заслуживает взгляда
 * персонала в админке, а не ещё одной кнопки «добавить».
 */
export const MAX_PHONES_PER_ENTRY = 10;

export type EditStatus = 0 | 1 | 2 | 3;

/**
 * Ответ `POST /api/suggest` — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true }` по памяти — `NextResponse.json()`
 * принимает `any`, то есть TypeScript тело НЕ проверял вовсе. А ответ у этого эндпоинта
 * ВСЕГДА один и по замыслу: человек не должен узнать, что именно сделал сервер (новая
 * организация или очередь правок), — потому что ответ стал бы оракулом очереди модерации.
 * Значит, «успех» — это и есть весь ответ, и объявлять его надо.
 *
 * ⚠️ Владелец формы — этот модуль: приём номера, предложенного посетителем, и есть его
 * работа (`createEntryEdit` — очередь правок; новая организация ложится рядом, в тот же
 * справочник). Форма ответа живёт там же, где и правило, — иначе правка одного места
 * ничего не сказала бы остальным.
 */
export type SuggestAnswer = {
  /** Успех. */
  ok: true;
};

/**
 * Статус записи, созданной по предложению посетителя: ВСЕГДА черновик.
 *
 * ⚠️ Почему это правило, а не строка в роуте. Правило владельца 2026-08-29: предложение
 * НИКОГДА не публикуется само — наружу уходит только то, что супер-админ проверил руками.
 * Прежде оно держалось на ОДНОМ литерале `status: "draft"` в роуте `/api/suggest`, и больше
 * ничем:
 *
 *   • access-правило коллекции (`access.create: superadmin`) на этом пути НЕ ИСПОЛНЯЕТСЯ.
 *     Локальный API Payload по умолчанию обходит права: `overrideAccess = true`
 *     (`node_modules/payload/dist/collections/operations/local/create.js`), а правило
 *     вызывается только при `overrideAccess: false`
 *     (`node_modules/payload/dist/collections/operations/create.js`: `if (!overrideAccess) …`).
 *     То есть «пишет только персонал» на пути анонимного предложения не охраняло ничего;
 *   • `defaultValue: "draft"` у поля `status` не срабатывает — статус передан явно;
 *   • access-правило ЧТЕНИЯ держит черновик невидимым для анонима, но публикацию оно не
 *     запрещает: опубликованную запись аноним прочитает.
 *
 * Итог: «гейт продублирован дважды», как это называлось в роуте, был на самом деле один раз
 * — и стоял в строке, которую можно переписать, и ни сборка, ни CI этого не видели.
 *
 * Теперь статус черновика ставит ВЛАДЕЛЕЦ этого правила, и подсунуть его нельзя: у данных
 * предложения поля `status` нет вовсе (см. `SuggestedEntry`).
 */
export const SUGGESTION_STATUS = "draft" as const;

/**
 * Что предлагает посетитель — и одновременно запись справочника, которую он предлагает.
 *
 * ⚠️ Поля `status` здесь нет и быть не должно: тип — половина гейта. С полем `status`
 * TypeScript пропустил бы `status: "published"` из роута, и защита снова стала бы
 * добровольной — ровно то, чем она была до этого правила.
 *
 * ⚠️ Категория — тем же перечислением, что у коллекции (`EntryCategory`, `lib/sites.ts`):
 * значения совпадают с `collections/Entries.ts`, и сверены сборкой типов.
 */
export type SuggestedEntry = {
  name: string;
  category: EntryCategory;
  phones: { number: string }[];
  address?: string;
  note?: string;
  source: string;
};

/**
 * Тело записи, которую создаёт предложение.
 *
 * ⚠️ Статус — ТОЛЬКО здесь. Всё, что могло бы его переопределить, отсечено типом выше: у
 * предложения нет поля `status`, а функция подставляет черновик сама.
 */
export function suggestedEntryData(
  input: SuggestedEntry,
): SuggestedEntry & { status: typeof SUGGESTION_STATUS } {
  return { ...input, status: SUGGESTION_STATUS };
}

/**
 * Создать запись справочника по предложению посетителя — всегда черновиком.
 *
 * ⚠️ `overrideAccess: true` — СОЗНАТЕЛЬНО и написано явно. Локальный API Payload и так
 * обходит access-правила, и `access.create` коллекции («пишет только персонал») этот путь не
 * охраняет: предложение по определению приходит от анонима. Значит, охранять публикацию
 * обязан владелец правила — статусом черновика, который ставится здесь и больше нигде.
 *
 * ⚠️ Публикацию делает персонал — из админки (`access.update`), то есть мимо этого модуля.
 * Сид (`payload.config.ts`) — единственное ещё место, где запись создаётся с другим
 * статусом, и это решение владельца от 2026-10-07 (партия «ищем» опубликована без прозвона).
 */
export async function createSuggestedEntry(payload: Payload, input: SuggestedEntry): Promise<void> {
  await payload.create({
    collection: "entries",
    data: suggestedEntryData(input),
    overrideAccess: true,
  });
}

export type EntryEdit = {
  id: number;
  entryId: number;
  entryName: string;
  /** Статус записи, к которой правка: персоналу важно видеть, что это черновик. */
  entryStatus: string | null;
  entryPhones: string[];
  raw: string;
  note: string | null;
  at: string;
};

/**
 * Годится ли строка как номер для очереди: это номер И хотя бы пять цифр.
 *
 * ⚠️ Правило — общее (`phoneAccepted`, `lib/phone-key.ts`): и форма номера, и счёт цифр, и
 * порог. Прежде здесь стояла своя выжимка цифр из строки (правило «сколько цифр в номере»
 * было написано в четырёх местах и в двух видах) и своя проверка «есть ли цифры» — а правка
 * одного места ничего не говорила бы остальным.
 *
 * ⚠️ И «строка записана как НОМЕР» — тоже часть этого правила. Без него проверка отвечала на
 * вопрос «есть ли в строке цифры», а спрашивали-то «это номер» — и в очередь правок проходило
 * всё, в чём нашлось пять цифр: «цена 150 - 200», «тел 8912000 вожу газель». Приёмка
 * персоналом публиковала такую строку в карточке КАК НОМЕР, а из поля «телефон» строилась
 * ссылка «позвонить» — то есть витрина показывала «цена 150 - 200», а ссылка звала
 * `tel:150200`. Правило владельца от 2026-08-29 («наружу уходит ТОЛЬКО проверенный номер») на
 * это отвечало своим способом — ценой, что номер нельзя опубликовать, потому что номера там
 * нет.
 *
 * ⚠️ Порт «сколько цифр» — у владельца (`MIN_DIGITS_PUBLISH`, `lib/phone-key.ts`), и он НЕ
 * равен порогу фильтра комментариев и порогу телефона для обратного звонка: числа прежние,
 * а решение свести их к одному — за владельцем.
 */
export function acceptablePhone(raw: string): boolean {
  return phoneAccepted(raw, MIN_DIGITS_PUBLISH);
}

/**
 * Положить номер в очередь. Повтор того же номера к той же записи, пока правка ждёт, строки
 * не добавляет — это и есть антизаливка: десять человек, одна строка.
 */
export async function createEntryEdit(
  entryId: number,
  raw: string,
  note: string | null,
  pool: Pool = trackPool(),
): Promise<"created" | "exists" | "bad_phone"> {
  // ⚠️ Границы номера и примечания — общими правилами (`lib/form-limits.ts`). Те же числа
  // стоят в форме предложения и в её роуте, а правило обязано быть одно: правка одной
  // половины разъезжалась бы с другой молча, и очередь правок принимала бы номер, который
  // форма уже не показывает.
  const clean = textOf(raw, MAX_PHONE);
  if (!acceptablePhone(clean)) return "bad_phone";
  const r = await pool.query(
    `INSERT INTO market.entry_edit (entry_id, kind, value, raw, note)
     VALUES ($1, 0, $2, $3, $4)
     ON CONFLICT (entry_id, kind, value) WHERE status = 0 DO NOTHING`,
    [entryId, phoneKey(clean), clean, textOf(note, MAX_NOTE) || null],
  );
  return (r.rowCount ?? 0) > 0 ? "created" : "exists";
}

async function decide(id: number, status: EditStatus, q: { query: Pool["query"] }): Promise<boolean> {
  const r = await q.query(
    `UPDATE market.entry_edit SET status = $2, decided_at = now() WHERE id = $1 AND status = 0`,
    [id, status],
  );
  return (r.rowCount ?? 0) > 0;
}

export type ApproveResult = "added" | "already" | "gone" | "full" | "not_found";

/**
 * Ключ advisory-замка карточки для приёмки правки.
 *
 * ⚠️ Зачем отдельная функция, а не строка в запросе. Замок — часть ПРАВИЛА «потолок
 * номеров не обходится», и правило проверяется гейтом (`check:track`), а гейт должен держать
 * тот же ключ, что и модуль. Тот же приём, что у `workerLockKey` в `lib/ratings.ts`.
 */
export function entryEditLockKey(entryId: number): string {
  return `entry-edit:${entryId}`;
}

/**
 * Персонал позвонил и принимает номер.
 *
 * ⚠️ Порядок шагов выстрадан заранее, а не на проде. Сначала читаем запись, и читаем
 * ПРАВИЛОМ (`readEntryForStaff`, `lib/entry-read.ts`): отсутствующей записи нет в ответе
 * (внешнего ключа на entries нет намеренно — запись могли удалить, пока правка ждала), а
 * ошибка чтения уходит наверх исключением и ПРАВКУ НЕ ГАСИТ. Такая правка гаснет со
 * статусом 3 — автомат, а не отказ персонала.
 *
 * ⚠️ Раньше здесь стояло `findByID(...).catch(() => null)`, и это была ложь, а не мягкость:
 * `.catch` ловил НЕ «записи нет», а ЛЮБУЮ ошибку чтения. Оборвалось соединение с базой —
 * и правка гасилась со статусом 3, номер, предложенный посетителем, ПРОПАДАЛ НАВСЕГДА, а
 * персоналу говорилось «запись удалена — правка погашена». То есть отказ базы выдавался за
 * «карточку удалили». Теперь ошибка чтения доходит до потребителя: правка остаётся в
 * очереди, персонал видит «не получилось — обновите страницу» и может нажать ещё раз.
 *
 * Помечать правку принятой ДО чтения было бы ошибкой: чтение отсутствующей записи
 * возвращало бы «записи нет», персонал получил бы 500, а строка уже сгорела бы — номер не
 * добавлен никуда, и одна удалённая карточка навсегда съедала бы очередь.
 *
 * И запись карточки идёт ДО пометки: упала запись — правка осталась ждущей, её можно
 * принять ещё раз. Существующим номерам передаются их id, чтобы адаптер не перевыпускал
 * их без нужды.
 *
 * ⚠️ Потолок номеров проверялся СЧЁТОМ, а номер дописывался следующим шагом. Между ними
 * было окно, в котором потолок ещё не помечен израсходованным, — и это окно обходилось
 * ПАРАЛЛЕЛЬНЫМИ приёмками: два персонала, принявшие две разные правки одной карточки,
 * видели одно и то же число номеров и оба дописывали. Карточка переходила потолок
 * (`MAX_PHONES_PER_ENTRY`), а потолок — это обещание человеку, а не украшение.
 *
 * Теперь счёт и правка — в одной транзакции под advisory-замком карточки, а карточка
 * ПЕРЕЧИТЫВАЕТСЯ под этим замком. Второй, дождавшись первого, увидит уже дописанный номер
 * и получит отказ. Замок ждёт только эту карточку. Одиночный запрос ведёт себя как прежде.
 *
 * ⚠️ И ещё одно правило, которое advisory-замок карточки НЕ держит: решение по самой правке.
 * `rejectEntryEdit` (персонал) и `expireStaleEntryEdits` (регламент) правят строку очереди
 * напрямую и замок карточки не берут.
 *
 * Что из этого получалось. Правило «запись идёт ДО пометки» выбрано осознанно (упала запись —
 * правка осталась ждущей), и оно рассчитано на то, что решение принимается ОДИН раз. Но
 * строка правки читалась ДО транзакции, а `decide()` в конце смотрел на `status = 0` уже
 * ПОСЛЕ записи — и его результат никто не проверял. Между чтением и записью правку успевали
 * отклонить (персонал) или погасить (регламент), и тогда:
 *   • номер УЖЕ попадал в опубликованную карточку — то есть публиковался номер, который
 *     персонал отклонил (или который регламент погасил как просроченный);
 *   • а сама правка оставалась отклонённой — то есть карточка и очередь говорили разное.
 *
 * Теперь строка правки блокируется (`FOR UPDATE`) перед записью номера в карточку, и отклонение
 * или погашение, пришедшие следом, УПИРАЮТСЯ в эту блокировку и после нашего COMMIT
 * отпадают: строка уже не `status = 0`, и `WHERE` их обновления больше не срабатывает.
 * Побочный выигрыш — две параллельные приёмки ОДНОЙ правки не могут дописать номер дважды:
 * вторая дожидается первой и либо видит «номер уже в карточке», либо «правка не найдена», —
 * но номер второй раз не появляется. Поведение одиночного запроса прежнее.
 */
export async function approveEntryEdit(
  payload: Payload,
  id: number,
  pool: Pool = trackPool(),
): Promise<ApproveResult> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Читаем правку — по этой строке мы узнаём карточку, к которой относится advisory-замок.
    // Решение по самой правке проверяется НИЖЕ, под блокировкой её строки.
    const { rows } = await c.query<{ entry_id: number; value: string; raw: string }>(
      `SELECT entry_id, value, raw FROM market.entry_edit WHERE id = $1 AND status = 0`,
      [id],
    );
    const edit = rows[0];
    if (!edit) {
      await c.query("ROLLBACK");
      return "not_found";
    }
    await takeAdvisoryLock(c, entryEditLockKey(edit.entry_id));

    const entry = await readEntryForStaff(payload, edit.entry_id);
    if (!entry) {
      await decide(id, 3, c);
      await c.query("COMMIT");
      return "gone";
    }

    const phones = entry.phones ?? [];
    // ⚠️ «Номер уже в карточке» — общим правилом (`cardPhoneKeys`, `lib/entry-phones.ts`):
    // раньше здесь был свой поиск по полям карточки, — а это шестая копия одного правила.
    // Ключ в очереди (`edit.value`) — уже нормализованный, поэтому сверка ключа с ключами
    // карточки даёт тот же ответ, что и прежний поиск по полям.
    if (cardPhoneKeys(phones).includes(edit.value)) {
      await decide(id, 1, c);
      await c.query("COMMIT");
      return "already";
    }
    // Потолок проверяется по карточке, ПРОЧИТАННОЙ под замком: без этого параллельные
    // приёмки видели бы одно и то же число номеров и обе дописали бы свой.
    if (phones.length >= MAX_PHONES_PER_ENTRY) {
      await c.query("ROLLBACK");
      return "full";
    }

    // ⚠️ Строка правки блокируется ЗДЕСЬ — перед самой записью в карточку.
    //
    // Порядок важен: блокировка строки берётся ПОСЛЕ advisory-замока карточки и ПОСЛЕ всех
    // проверок, иначе две приёмки разных правок одной карточки встали бы друг другу в
    // deadlock: первая держит блокировку своей строки и ждёт advisory-замок, вторая —
    // наоборот. Сначала advisory-замок (он сериализует приёмки одной карточки), потом
    // блокировка строки (она сериализует решение по конкретной правке).
    const { rows: [fresh] } = await c.query<{ status: number }>(
      `SELECT status FROM market.entry_edit WHERE id = $1 FOR UPDATE`, [id],
    );
    // Правку отклонили (персонал) или погасили (регламент), пока мы ждали. Номер в
    // опубликованную карточку не попадает — и карточка с очередью не спорят.
    if (!fresh || fresh.status !== 0) {
      await c.query("ROLLBACK");
      return "not_found";
    }

    await payload.update({
      collection: "entries",
      id: entry.id,
      data: { phones: [...phones.map((p) => ({ id: p.id, number: p.number })), { number: edit.raw }] },
      overrideAccess: true,
    });
    // ⚠️ Решение обязано состояться. Строка заблокирована нами, `status = 0` мы прочитали
    // в этой же транзакции — то есть `decide` обязан попасть ровно в одну строку. Если не
    // попал — правило «решение принимается один раз» где-то нарушено, и молчать об этом
    // нельзя: номер-то уже в карточке, и очередь должна об этом знать.
    if (!(await decide(id, 1, c))) {
      await c.query("ROLLBACK");
      throw new Error(`правка ${id}: решение не записалось — строка изменилась под блокировкой`);
    }
    await c.query("COMMIT");
    return "added";
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function rejectEntryEdit(id: number, pool: Pool = trackPool()): Promise<boolean> {
  return decide(id, 2, pool);
}

/** Персоналу: ждущие правки. Имена и номера записей — из Payload, чтобы не дублировать. */
export async function pendingEntryEdits(
  payload: Payload,
  pool: Pool = trackPool(),
): Promise<EntryEdit[]> {
  const { rows } = await pool.query<{
    id: number; entry_id: number; raw: string; note: string | null; at: Date;
  }>(
    `SELECT id, entry_id, raw, note, at FROM market.entry_edit WHERE status = 0 ORDER BY at LIMIT 200`,
  );
  if (rows.length === 0) return [];
  // ⚠️ Чтение записей — ЦЕЛИКОМ (`readByIds`, `lib/payload-read.ts`).
  //
  // Раньше здесь стояло `limit: 200` рядом с пределом выборки 200 — и числа совпадали
  // лишь случайно: подними любое из них, и чтение начнёт ронять записи молча (персонал
  // увидел бы «#<id> (запись удалена)» у живой карточки). Потолок выборки и потолок
  // чтения — разные числа и разные места.
  const entries = await readByIds<Entry>(payload, "entries", rows.map((r) => r.entry_id), {
    depth: 0, overrideAccess: true,
  });
  const byId = new Map(entries.map((d) => [d.id, d]));
  return rows.map((r) => {
    const e = byId.get(r.entry_id);
    return {
      id: r.id,
      entryId: r.entry_id,
      entryName: e?.name ?? `#${r.entry_id} (запись удалена)`,
      entryStatus: e?.status ?? null,
      entryPhones: (e?.phones ?? []).map((p) => p.number),
      raw: r.raw,
      note: r.note,
      at: r.at.toISOString(),
    };
  });
}

/** Погасить правки, до которых персонал не дошёл за срок. Идемпотентно. */
export async function expireStaleEntryEdits(
  pool: Pool = trackPool(),
  now: Date = new Date(),
  days: number = EDIT_GRACE_DAYS,
): Promise<number> {
  const before = daysBefore(now, days);
  const r = await pool.query(
    `UPDATE market.entry_edit SET status = 3, decided_at = $2 WHERE status = 0 AND at < $1`,
    [before, now],
  );
  return r.rowCount ?? 0;
}

/**
 * Решённые правки старше срока — вон. Номер бизнеса персональными данными не является, но
 * примечание — свободный текст, и человек мог написать туда что угодно, включая свой
 * телефон. Бессрочно такое не лежит.
 */
export async function pruneEntryEdits(
  pool: Pool = trackPool(),
  now: Date = new Date(),
  days: number = EDIT_RETENTION_DAYS,
): Promise<number> {
  const { count } = await deleteOlderThan(
    pool,
    { table: "market.entry_edit", olderThan: "decided_at", where: "status <> 0" },
    daysBefore(now, days),
  );
  return count;
}

export async function entryEditsReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["market.entry_edit"]);
}
