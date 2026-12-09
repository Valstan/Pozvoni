// Комментарии посетителей под номерами справочника — решение владельца 2026-09-10:
// «телефоны надо сделать с заметками, с комментами, чтобы люди могли под ними оставить
// комменты: что это неправильный номер, или трубку не берут, или они молодцы — классно
// катают, цены дешёвые, не опаздывают».
//
// ⚠️ ЭТО ОТМЕНЯЕТ ЧАСТЬ docs/RATINGS.md, и отмена осознанная. Там записано «текста нет —
// нечего модерировать, нечего цитировать в суде», и до сегодня это было правдой. Владелец
// решил (ответ на прямой вопрос 2026-09-10): комментарии публикуются СРАЗУ, с жалобой и
// скрытием. Риск клеветы и 152-ФЗ по людям, упомянутым в тексте, принят им явно — до
// правового контура спринта 7. Что его удерживает: страница /pravila, жалоба с устройства,
// автоскрытие при трёх жалобах, очередь персонала, требование удаления у владельца
// карточки, запрет телефонов и ссылок в тексте, сроки хранения. Разбор — docs/COMMENTS.md.
//
// Автора нет по построению: ни аккаунта, ни IP, ни имени. Только device_ref — HMAC от
// локального install_id, тот же псевдоним, что у краудсигналов и кармы. Дамп базы не
// отвечает «кто написал», но отвечает «то же ли это устройство» — ровно столько, сколько
// нужно правилам «не больше N в сутки» и «одна жалоба с устройства».
//
// Адресат — пара (entry_id, phone_key). `phone_key = ''` — про организацию целиком, иначе
// ключ номера из lib/phone-key.ts, единственного нормализатора в продукте (им же пользуется
// карма). Лента и счётчик показывают только комментарии к номерам, которые у карточки есть
// СЕЙЧАС: персонал исправил неверный номер — комментарий «неправильный номер» относился к
// старой строке и с карточки уходит сам. Это не побочный эффект на словах: фильтр стоит и в
// `listComments`, и в `commentCounts`, и проверяется в scripts/check-track.mjs.

import type { Pool } from "pg";
import type { Payload } from "payload";
import { trackPool } from "./track-db.ts";
import { relationsExist, relationsReady } from "./schema-ready.ts";
import { deviceRef } from "./crowd-signals.ts";
import { ORG_KEY } from "./phone-key.ts";
// ⚠️ Ключи номеров карточки — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`): правило «есть ли такой
// номер у карточки» было написано здесь, в двух роутах и в двух компонентах, — то есть в
// ПЯТИ местах, и ни одно из них не было названо. Теперь оно одно, и лента/счётчик берут его
// оттуда. Поведение прежнее: набор ключей у карточки тот же, что был (см. владельца).
import { cardPhoneKeys } from "./entry-phones.ts";
import { checkText, cleanText, type BadText } from "./comment-text.ts";
import { readByIds } from "./payload-read.ts";
import { readAllRows } from "./sql-read.ts";
// Advisory-замок — у владельца (`lib/advisory-lock.ts`): способ взять замок один на продукт,
// а ключ остаётся у своего модуля (см. `commentLockKey` ниже).
import { takeAdvisoryLock } from "./advisory-lock.ts";
import { utcDayStart } from "./day.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { daysBefore, deleteOlderThan } from "./retention-cut.ts";
// ⚠️ Сроки жизни комментариев — у ВЛАДЕЛЬЦА (`lib/retention-limits.ts`): их называет человек
// на экране, и число, которым считает регламент, обязано быть тем же самым. Раньше сроки
// жили здесь, а страницы правил и «Ваши данные» брали их отсюда, — то есть семейство
// сроков было разнесено по доменам и правило «срок назван из владельца» нельзя было ни
// исполнить, ни проверить.
import { COMMENT_RETENTION_DAYS, HIDDEN_RETENTION_DAYS } from "./retention-limits.ts";

// ⚠️ Правило текста комментария — нормализация, границы длины и сама проверка — живёт в
// `lib/comment-text.ts`, один экземпляр на сервер и клиента. Здесь оно ПРИМЕНЯЕТСЯ, но не
// переэкспортируется.
//
// Раньше стоял реэкспорт (`export { cleanText, checkText, MIN_LEN, MAX_LEN }`), и это был
// второй путь импорта к правилу — ровно тот, что гейт `check:brain` §5.23 запрещает у
// границ. Чем это было плохо на деле:
//
//   • `/pravila` брал верхнюю границу длины (`MAX_LEN`) ОТСЮДА, а не у владельца, — то
//     есть правило читалось в двух местах, и правка владельца разъезжалась бы с читателем;
//   • `scripts/check-track.mjs` проверял «правило — один экземпляр» ТОЖЕ ЧЕРЕЗ этот путь
//     (`cm.cleanText === ct.cleanText`), — то есть гейт зависел от того, что лишний путь
//     жив. Убери реэкспорт — и гейт падал бы, а не доказывал. Ровно та грабля, что
//     разобрана с `MAX_BATCH` в промте КАРМАНА #908: гейт, который проверяет, что путь
//     один, не должен через этот путь идти.
//
// Теперь единственный путь — к владельцу. Тип `BadText` тоже: `/api/comment` берёт его
// оттуда же.

/** Три жалобы с разных устройств — комментарий скрывается до проверки. */
export const REPORTS_TO_HIDE = 3;
export const PER_DEVICE_PER_ENTRY_DAY = 3;
export const PER_DEVICE_DAY = 10;
export const PAGE_FIRST = 3;
export const PAGE_MORE = 10;

/** 0 виден, 1 скрыт до проверки, 2 скрыт персоналом, 3 возвращён персоналом. */
export type CommentState = 0 | 1 | 2 | 3;

// (правило текста комментария — нормализация, границы длины и сама проверка —
//  в lib/comment-text.ts, единственный экземпляр на сервер и клиента)
// (ключи номеров карточки — в lib/entry-phones.ts, единственный экземпляр на сервер и клиента)

/**
 * Ключ advisory-замка комментария: псевдоним устройства.
 *
 * ⚠️ Зачем отдельная функция, а не строка в запросе. Замок — часть ПРАВИЛА «потолок „за сутки“
 * не обходится», и правило проверяется гейтом (`check:track`), а гейт должен держать ТОТ ЖЕ
 * ключ, что и модуль: иначе проверка доказывает не то, что заявляет, а просто «гонка не
 * проявилась».
 *
 * ⚠️ Что было. Здесь стоял голый `ref.toString("hex")` прямо в запросе — ключа как ПРАВИЛА не
 * было, и взять его было нечем: гейт для комментариев держал только поведение (окно widened),
 * а «тот же ключ, что и модуль» не мог. То есть правило, записанное в коде четырьмя другими
 * модулями («гейт должен держать тот же ключ, что и модуль»), в ПЯТОМ месте было нарушено, и
 * гейт этого не видел. Тот же приём, что у `workerLockKey` в `lib/ratings.ts` и `claimLockKey`
 * в `lib/market.ts`.
 *
 * ⚠️ Ключ прежний — псевдоним устройства: поведение не меняется, а теперь он назван.
 */
export function commentLockKey(deviceRefValue: Buffer): string {
  return deviceRefValue.toString("hex");
}

export type AddResult =
  | { ok: true; id: number }
  | { ok: false; reason: BadText | "too_many" };

/**
 * Опубликовать. Сразу — решение владельца. Лимит по устройству считается в базе: это
 * единственный барьер без IP. Сброс localStorage его обнуляет, и это принято тем же доводом,
 * что у краудсигналов: цена ошибки — мусор в ленте, а не утечка.
 */
export async function addComment(
  entryId: number,
  key: string,
  text: string,
  installId: string,
  pool: Pool = trackPool(),
  now: Date = new Date(),
): Promise<AddResult> {
  const body = cleanText(text);
  const bad = checkText(body);
  if (bad) return { ok: false, reason: bad };

  const ref = deviceRef(installId);
  // «За сутки» — календарные сутки UTC, как во всём продукте (`lib/day.ts`, единственный
  // экземпляр календарной даты). Раньше здесь стояло скользящее окно в 24 часа
  // (`now - 86_400_000`), и это было вторым окном «суток» в продукте: комментарий,
  // оставленный вчера вечером, продолжал считаться сегодняшним, а лимит, обещанный
  // человеку словами «за сутки», обнулялся не в полночь, а через сутки после первого
  // комментария. Замер расхождения — docs/sessions/2026-12-01-maintenance-468.md.
  const since = utcDayStart(now);

  // ⚠️ Проверка лимита и вставка — В ОДНОЙ ТРАНЗАКЦИИ, под блокировкой по устройству.
  //
  // Раньше это были два отдельных запроса: счёт, потом вставка. Между ними — окно, в
  // которое лимит ещё не помечен израсходованным, и это окно обходилось ПАРАЛЛЕЛЬНЫМИ
  // запросами: четыре одновременных запроса с одного устройства видели одно и то же
  // число и все четыре вставляли. Потолок, обещанный человеку словами «не больше 3
  // комментариев к карточке и 10 всего за сутки», тем самым не держался — а лимит и есть
  // единственный барьер без IP (адресов посетителей у приложения нет, см. `lib/rate-limit.ts`),
  // то есть параллельными запросами он обходился целиком.
  //
  // Живой пример, а не абстракция: человек жмёт «Опубликовать» на медленной сети, не
  // видит ответа и жмёт ещё раз — и в ленте появляется два одинаковых комментария.
  //
  // Блокировка — advisory, по псевдониму устройства: ждёт только то устройство, чей
  // лимит проверяется, а разные устройства не мешают друг другу. Ключ — `hashtextextended`
  // от hex псевдонима: 64-символьная строка в ключ не годится, а хеш берёт база.
  // Блокировка держится до конца транзакции, то есть до COMMIT/ROLLBACK — утечки нет.
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await takeAdvisoryLock(c, commentLockKey(ref));
    const { rows: [cnt] } = await c.query<{ n_all: number; n_here: number }>(
      `SELECT count(*)::int AS n_all, count(*) FILTER (WHERE entry_id = $2)::int AS n_here
         FROM market.comment WHERE device_ref = $1 AND at >= $3`,
      [ref, entryId, since],
    );
    if (cnt.n_here >= PER_DEVICE_PER_ENTRY_DAY || cnt.n_all >= PER_DEVICE_DAY) {
      await c.query("ROLLBACK");
      return { ok: false, reason: "too_many" };
    }

    const { rows: [r] } = await c.query<{ id: number }>(
      `INSERT INTO market.comment (entry_id, phone_key, body, device_ref, at)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [entryId, key, body, ref, now],
    );
    await c.query("COMMIT");
    return { ok: true, id: r.id };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export type CommentItem = { id: number; phoneKey: string; text: string | null; at: string };

/**
 * Ответ ленты комментариев — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Зачем владелец здесь, а не в компоненте. Это ФОРМА того, что сервер кладёт в ответ
 * `GET /api/comment`, и браузер берёт её отсюда (`components/EntryComments.tsx`).
 *
 * Что было. Форма ленты была написана ДВАЖДЫ: здесь — у модуля, который комментарии
 * читает, и в компоненте — у виджета, который их рисует (`type Item = { id: number;
 * phoneKey: string; text: string | null; at: string }`). Формы совпали — сегодня, — но
 * совпали случайно: это два независимых текста, и TypeScript проверял ответ по КОПИИ, а не
 * по той форме, которую сервер шлёт на самом деле.
 *
 * ⚠️ Импорт — ТОЛЬКО ТИПОВОЙ (`import type`): модуль ходит в базу и в Payload, а в браузер
 * ему нельзя; типовая импортация стирается сборщиком целиком.
 */
export type CommentFeedAnswer = {
  items: CommentItem[];
  /** Есть ли ещё строки за этой страницей. */
  more: boolean;
};

/**
 * Ответ действия с комментарием — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Форма ОДНА на три действия (`POST /api/comment`): «опубликовать» отдаёт `id` нового
 * комментария, «пожаловаться» — `hidden` (скрыт до проверки или нет), «удалить свой» —
 * ничего, кроме `ok`. Поля необязательные, и это честно: у каждого действия свой набор.
 *
 * ⚠️ Почему не три формы. Форма ответа — это договор сервера и браузера, и размножать её
 * по действиям — значит завести копии там, где копии не нужны: браузер всё равно читает
 * ответ одним способом и по одним полям.
 */
export type CommentActionAnswer = {
  ok: true;
  /** Идентификатор опубликованного комментария — у действия «опубликовать». */
  id?: number;
  /** Скрыт ли комментарий до проверки — у действия «пожаловаться». */
  hidden?: boolean;
};

/**
 * Лента карточки: свежие сверху, курсор по id. Показываются видимые (0, 3) и скрытые до
 * проверки (1) — заглушкой без текста. Исчезновение без следа сделало бы механизм жалоб
 * невидимым: трое сговорившихся стирали бы неудобное молча. Скрытое персоналом (2) не
 * показывается вовсе — решение уже принято, «до проверки» было бы неправдой.
 */
export async function listComments(
  entryId: number,
  currentKeys: string[],
  before: number | null,
  limit: number,
  pool: Pool = trackPool(),
): Promise<CommentItem[]> {
  const { rows } = await pool.query<{
    id: number; phone_key: string; body: string; at: Date; state: number;
  }>(
    `SELECT id, phone_key, body, at, state FROM market.comment
      WHERE entry_id = $1 AND state IN (0, 1, 3)
        AND (phone_key = '' OR phone_key = ANY($2::text[]))
        AND ($3::int IS NULL OR id < $3)
      ORDER BY id DESC LIMIT $4`,
    [entryId, currentKeys, before, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    phoneKey: r.phone_key,
    // Текст скрытого не отдаётся никому, включая автора: лента грузится без installId.
    text: r.state === 1 ? null : r.body,
    at: r.at.toISOString(),
  }));
}

/**
 * Сколько строк увидит человек, развернув ленту, — по тем же правилам, что `listComments`:
 * число на кнопке обязано совпасть с числом строк за ней.
 */
export async function commentCounts(
  entries: { id: number; phones?: { number: string }[] | null }[],
  pool: Pool = trackPool(),
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (entries.length === 0) return out;
  const keys = new Map(entries.map((e) => [e.id, cardPhoneKeys(e.phones)]));
  const { rows } = await pool.query<{ entry_id: number; phone_key: string; n: number }>(
    `SELECT entry_id, phone_key, count(*)::int AS n FROM market.comment
      WHERE entry_id = ANY($1) AND state IN (0, 1, 3) GROUP BY entry_id, phone_key`,
    [[...keys.keys()]],
  );
  for (const r of rows) {
    if (r.phone_key !== ORG_KEY && !(keys.get(r.entry_id) ?? []).includes(r.phone_key)) continue;
    out.set(r.entry_id, (out.get(r.entry_id) ?? 0) + r.n);
  }
  return out;
}

/**
 * Жалоба. Анти-накрутка — первичный ключ (комментарий, устройство), как у краудсигналов:
 * повтор с того же устройства не создаёт строку и не двигает счётчик.
 *
 * Возвращённый персоналом (3) жалобами больше не скрывается: иначе трое настойчивых гасили
 * бы его по кругу после каждого решения. Жалобы при этом считаются дальше.
 */
export async function reportComment(
  id: number,
  installId: string,
  pool: Pool = trackPool(),
): Promise<"hidden" | "counted" | "not_found"> {
  const { rows: [c] } = await pool.query<{ state: number }>(
    `SELECT state FROM market.comment WHERE id = $1`,
    [id],
  );
  // Скрытый персоналом не показывается — жаловаться не на что.
  if (!c || c.state === 2) return "not_found";

  await pool.query(
    `INSERT INTO market.comment_report (comment_id, device_ref) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [id, deviceRef(installId)],
  );
  const { rows: [u] } = await pool.query<{ state: number }>(
    `UPDATE market.comment c
        SET reports = r.n,
            state = CASE WHEN c.state = 0 AND r.n >= $2 THEN 1 ELSE c.state END,
            hidden_at = CASE WHEN c.state = 0 AND r.n >= $2
                             THEN COALESCE(c.hidden_at, now()) ELSE c.hidden_at END
       FROM (SELECT count(*)::int AS n FROM market.comment_report WHERE comment_id = $1) r
      WHERE c.id = $1
  RETURNING c.state`,
    [id, REPORTS_TO_HIDE],
  );
  return u?.state === 1 ? "hidden" : "counted";
}

/**
 * Автор удаляет своё — самый дешёвый ответ на «уберите мой текст», без аккаунта и переписки.
 * Право — совпадение псевдонима устройства; список «моих» в браузере только подсказывает
 * интерфейсу, где рисовать кнопку, и прав не даёт.
 */
export async function removeOwnComment(
  id: number,
  installId: string,
  pool: Pool = trackPool(),
): Promise<"removed" | "not_yours" | "not_found"> {
  const r = await pool.query(
    `DELETE FROM market.comment WHERE id = $1 AND device_ref = $2`,
    [id, deviceRef(installId)],
  );
  if ((r.rowCount ?? 0) > 0) return "removed";
  const { rows } = await pool.query(`SELECT 1 FROM market.comment WHERE id = $1`, [id]);
  return rows.length > 0 ? "not_yours" : "not_found";
}

// --- модерация -----------------------------------------------------------------------

export type ModerationRow = {
  id: number;
  entryId: number;
  entryName: string;
  phoneKey: string;
  text: string;
  at: string;
  state: CommentState;
  reports: number;
  /** Владелец карточки потребовал удалить. */
  ownerDemand: boolean;
};

type RawRow = {
  id: number; entry_id: number; phone_key: string; body: string; at: Date;
  state: CommentState; reports: number; demanded: boolean;
};

// ⚠️ Имя записи может быть и вовсе отсутствовать (черновик без названия) — тогда подпись
// «#<id> (запись удалена)» выводится по `??`, и пустая строка её бы отменила.
const toRow = (r: RawRow, names: Map<number, string | undefined>): ModerationRow => ({
  id: r.id,
  entryId: r.entry_id,
  entryName: names.get(r.entry_id) ?? `#${r.entry_id} (запись удалена)`,
  phoneKey: r.phone_key,
  text: r.body,
  at: r.at.toISOString(),
  state: r.state,
  reports: r.reports,
  ownerDemand: r.demanded,
});

/**
 * Очередь персонала: скрытое до проверки и то, чего потребовал удалить владелец, — пока
 * персонал не вынес решения. Требование владельца идёт первым.
 */
export async function reviewQueue(pool: Pool = trackPool()): Promise<ModerationRow[]> {
  const { rows } = await pool.query<RawRow>(
    `SELECT id, entry_id, phone_key, body, at, state, reports,
            owner_demand_at IS NOT NULL AS demanded
       FROM market.comment
      WHERE decided_at IS NULL AND (state = 1 OR owner_demand_at IS NOT NULL)
      ORDER BY (owner_demand_at IS NULL), COALESCE(owner_demand_at, hidden_at, at)
      LIMIT 200`,
  );
  return rows.map((r) => toRow(r, new Map()));
}

async function namesOf(payload: Payload, ids: number[]): Promise<Map<number, string | undefined>> {
  if (ids.length === 0) return new Map();
  // ⚠️ Чтение записей — ЦЕЛИКОМ (`readByIds`, `lib/payload-read.ts`).
  //
  // Раньше здесь стояло `limit: 300` рядом с пределом выборки 200 — и числа совпадали
  // лишь случайно: подними любое из них, и чтение начнёт ронять записи молча (персонал
  // увидел бы «#<id> (запись удалена)» у живой карточки). Потолок выборки и потолок
  // чтения — разные числа и разные места.
  //
  // ⚠️ Имя без имени остаётся `undefined`, а не пустой строкой: подпись «#<id> (запись
  // удалена)» у вызывающего выводится именно по `??`, и пустая строка её бы отменила —
  // персонал увидел бы вместо подписи ничего.
  const docs = await readByIds<{ id: number; name?: string | null }>(payload, "entries", ids, {
    depth: 0, overrideAccess: true,
  });
  return new Map(docs.map((d) => [d.id, d.name ?? undefined]));
}

/** Очередь персонала с названиями карточек — для /kabinet. */
export async function pendingComments(
  payload: Payload,
  pool: Pool = trackPool(),
): Promise<ModerationRow[]> {
  const rows = await reviewQueue(pool);
  const names = await namesOf(payload, rows.map((r) => r.entryId));
  return rows.map((r) => ({ ...r, entryName: names.get(r.entryId) ?? r.entryName }));
}

/**
 * Владелец карточки видит ВСЕ комментарии о ней, включая скрытые, и исход своего требования.
 * Это ответ на вопрос правового контура «что видит тот, о ком пишут».
 *
 * ⚠️ Чтение — ЦЕЛИКОМ (`readAllRows`, `lib/sql-read.ts`): потолок чтения не должен решать,
 * какие данные увидит человек. Здесь стоял `LIMIT 300`, и обещание выше было ложью: на
 * карточке, где комментариев больше трёхсот, владелец не видел остальные — и не мог
 * потребовать их удалить, потому что требование владелец ставит по ВИДИМОЙ строке. То же
 * обещание стоит на экране («ВСЕ комментарии о ней», `components/CabinetComments.tsx`).
 *
 * ⚠️ Порядок прежний — новые сверху (`id DESC`). Курсор по `id` даёт то же самое
 * постранично: следующая страница — «всё, что старше последней прочитанной строки».
 */
export async function commentsForOwner(
  payload: Payload,
  entryIds: number[],
  pool: Pool = trackPool(),
): Promise<ModerationRow[]> {
  if (entryIds.length === 0) return [];
  const rows = await readAllRows<RawRow>(
    pool,
    (cursor) => ({
      text: `SELECT id, entry_id, phone_key, body, at, state, reports,
                    owner_demand_at IS NOT NULL AS demanded
               FROM market.comment
              WHERE entry_id = ANY($1) AND ($2::int IS NULL OR id < $2)
              ORDER BY id DESC`,
      values: [entryIds, cursor ? cursor[0] : null],
    }),
    (r) => [r.id],
  );
  const names = await namesOf(payload, entryIds);
  return rows.map((r) => toRow(r, names));
}

/** Персонал согласился с жалобой. `hidden_at` ставится при ЛЮБОМ переходе в скрытое. */
export async function hideByStaff(id: number, pool: Pool = trackPool()): Promise<boolean> {
  const r = await pool.query(
    `UPDATE market.comment
        SET state = 2, hidden_at = COALESCE(hidden_at, now()), decided_at = now()
      WHERE id = $1`,
    [id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Персонал вернул. Решение персонала всегда последнее. */
export async function restoreByStaff(id: number, pool: Pool = trackPool()): Promise<boolean> {
  const r = await pool.query(
    `UPDATE market.comment SET state = 3, decided_at = now() WHERE id = $1`,
    [id],
  );
  return (r.rowCount ?? 0) > 0;
}

export type DemandResult =
  /** был виден — скрыт до проверки и поставлен в очередь */
  | "hidden"
  /** персонал его уже возвращал — требование снова в очереди, до решения он виден */
  | "requeued"
  /** требование уже подано и ждёт решения */
  | "already_pending"
  /** персонал рассмотрел требование и оставил комментарий */
  | "kept"
  /** комментарий уже скрыт персоналом */
  | "removed"
  | "not_found";

/**
 * Какая карточка у комментария — то есть о чём он написан.
 *
 * ⚠️ Зачем отдельная функция. Владелец требует удалить комментарий о СВОЕЙ карточке, и
 * вопрос «какая это карточка?» должен быть разрешён ДО того, как потребитель спросит
 * правило «моя ли она» (`isOwnCard`, `lib/entry-owner.ts`). Раньше потребитель шёл
 * обратным путём: брал список карточек владельца и проверял, есть ли нужная в списке, — то
 * есть вопрос «моя ли карточка?» решался СПИСКОМ, а правило имело два ответа.
 *
 * `null` — такого комментария нет.
 */
export async function commentEntryId(id: number, pool: Pool = trackPool()): Promise<number | null> {
  const { rows } = await pool.query<{ entry_id: number }>(
    `SELECT entry_id FROM market.comment WHERE id = $1`,
    [id],
  );
  return rows[0]?.entry_id ?? null;
}

/**
 * Требование владельца карточки удалить комментарий.
 *
 * ⚠️ Отдельно от жалоб, и это выстрадано заранее. В первом проекте требование было жалобой с
 * псевдонимом «owner:<id>» — и ломалось дважды: посетитель, приславший такой installId,
 * занимал слот владельца навсегда; а после того как персонал однажды вернул комментарий,
 * кнопка владельца превращалась в молчаливый `ok` без действия. Здесь требование — своя
 * отметка времени, оно ставит комментарий в очередь персонала из ЛЮБОГО видимого состояния,
 * а владелец всегда получает честный исход вместо `ok`.
 *
 * Сам владелец удалить чужой комментарий не может: справочник, где бизнес стирает критику
 * одним нажатием, врёт посетителю.
 *
 * ⚠️ Карточка — ПЕРЕДАНА, а не выведена из списка владельца. Раньше функция получала список
 * идентификаторов карточек владельца и отбирала комментарий по `entry_id = ANY(...)`. То есть
 * вопрос «чья это карточка?» решался ПОТРЕБИТЕЛЕМ — списком, — и правило «моя ли карточка»
 * имело два ответа: список здесь и сравнение владельца у владельца правила
 * (`isOwnCard`, `lib/entry-owner.ts`). Теперь потребитель решает вопрос правилом владельца
 * и передаёт сюда КАКУЮ карточку имеет комментарий, а решение «о своей ли карточке» — не его.
 */
export async function demandByOwner(
  entryId: number,
  id: number,
  pool: Pool = trackPool(),
): Promise<DemandResult> {
  const { rows: [c] } = await pool.query<{
    state: number; owner_demand_at: Date | null; decided_at: Date | null;
  }>(
    `SELECT state, owner_demand_at, decided_at FROM market.comment
      WHERE id = $1 AND entry_id = $2`,
    [id, entryId],
  );
  if (!c) return "not_found";
  if (c.state === 2) return "removed";
  if (c.owner_demand_at) {
    // ⚠️ Именно `>=`, а не `>`: обе отметки ставятся функцией `now()`, то есть это время
    // transaction start. Решение персонала физически следует за требованием, но при
    // совпадении до микросекунды строгое `>` давало «уже ждёт решения» — и гейт на этом
    // падал. Наблюдалось дважды: на чистом `main` и на ветке с правками, то есть к правкам
    // отношения не имеет. Равенство здесь означает «решение не раньше требования», а это и
    // есть смысл ответа «kept».
    return c.decided_at && c.decided_at >= c.owner_demand_at ? "kept" : "already_pending";
  }
  await pool.query(
    `UPDATE market.comment
        SET owner_demand_at = now(),
            state = CASE WHEN state = 0 THEN 1 ELSE state END,
            hidden_at = CASE WHEN state = 0 THEN COALESCE(hidden_at, now()) ELSE hidden_at END,
            decided_at = NULL
      WHERE id = $1`,
    [id],
  );
  return c.state === 3 ? "requeued" : "hidden";
}

// --- сроки ----------------------------------------------------------------------------

/**
 * Уборка по срокам. Возраст скрытого считается от `hidden_at`, а если его нет — от даты
 * создания: строка без конца жизни в этом проекте не допускается.
 */
export async function pruneComments(
  pool: Pool = trackPool(),
  now: Date = new Date(),
): Promise<{ visible: number; hidden: number; orphans: number }> {
  // ⚠️ Форма удаления — у владельца (`deleteOlderThan`, `lib/retention-cut.ts`): прежде каждая
  // из этих двух строк удаления была написана здесь руками.
  const a = await deleteOlderThan(
    pool,
    { table: "market.comment", olderThan: "at", where: "state IN (0, 3)" },
    daysBefore(now, COMMENT_RETENTION_DAYS),
  );
  const b = await deleteOlderThan(
    pool,
    { table: "market.comment", olderThan: "COALESCE(hidden_at, at)", where: "state IN (1, 2)" },
    daysBefore(now, HIDDEN_RETENTION_DAYS),
  );
  return { visible: a.count, hidden: b.count, orphans: await pruneOrphanComments(pool) };
}

/**
 * Комментарии к удалённым записям. Внешнего ключа на public.entries нет намеренно — сырые
 * схемы не завязываются на таблицы Payload, как и у market.claim.
 *
 * ⚠️ Гейт на существование таблицы не для красоты: в базе проверки схемы (CI) таблиц Payload
 * нет вовсе, и запрос без гейта уронил бы и проверку, и часовой тик регламента.
 */
export async function pruneOrphanComments(pool: Pool = trackPool()): Promise<number> {
  if (!(await relationsExist(pool, ["public.entries"]))) return 0;
  const r = await pool.query(
    `DELETE FROM market.comment c
      WHERE NOT EXISTS (SELECT 1 FROM public.entries e WHERE e.id = c.entry_id)`,
  );
  return r.rowCount ?? 0;
}

export async function commentsReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["market.comment"]);
}
