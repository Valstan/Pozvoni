// Рейтинги — спринт 9 (Фаза 2). Только числа, только бизнесам с кабинетом.
//
// Что удерживает риск, названный планом («оценки поимённых людей = персональные данные
// физлиц плюс клевета и войны конкурентов»), пока правовой контур (спринт 7) не построен:
//  1. Текста нет. Только звёзды 1–5: нечего модерировать, нечего опровергать, нечего
//     цитировать в суде.
//  2. Оценивать можно только карточку с владельцем: у кого нет кабинета, у того нет и
//     рейтинга — и некому «ответить», значит, нечего и получать.
//  3. Работников заводит сам бизнес в кабинете (имя — его слово и его ответственность);
//     посетители не создают «народное досье». Бизнес же может убрать работника — оценки
//     остаются в его общем рейтинге, но имя со страницы исчезает.
//  4. Один голос на устройство в день на бизнес (и отдельно на работника): первичный ключ,
//     как у краудсигналов, — повтор перезаписывает свой голос, а не добавляет второй.
//  5. Формула владельца: звёзды работников суммируются в рейтинг бизнеса — среднее по ВСЕМ
//     голосам (фирме и работникам) за год.

import type { Pool } from "pg";
import { trackPool } from "./track-db.ts";
import { relationsReady } from "./schema-ready.ts";
import { deviceRef } from "./crowd-signals.ts";
import { utcDay } from "./day.ts";
import { isDbInt } from "./request-input.ts";
import { takeAdvisoryLock } from "./advisory-lock.ts";
import { MAX_WORKER_NAME, MAX_WORKERS, MAX_STARS, MIN_STARS } from "./form-limits.ts";
// ⚠️ Окно рейтинга — у владельца сроков (`lib/retention-limits.ts`): его называет человек
// («за 365 дней»), и число обязано совпадать с тем, по которому регламент считает голоса.
import { RATING_WINDOW_DAYS } from "./retention-limits.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { dayBefore, deleteOlderThan } from "./retention-cut.ts";

export type Worker = { id: number; name: string; active: boolean };

/**
 * Ключ advisory-замка карточки: счёт активных работников и вставка нового — одна
 * транзакция.
 *
 * ⚠️ Зачем отдельная функция, а не строка в запросе. Замок — часть ПРАВИЛА «потолок не
 * обходится», и правило проверяется гейтом (`check:track`), а гейт должен держать тот же
 * ключ, что и модуль. Если ключ был бы строкой внутри `addWorker`, гейт не смог бы взять
 * его и доказать, что счёт и вставка идут под одним замком, — а проверка, которая не
 * может доказать главное, хуже отсутствующей.
 */
export function workerLockKey(entryId: number): string {
  return `worker:${entryId}`;
}

/**
 * Завести работника.
 *
 * ⚠️ Потолок `MAX_WORKERS` проверялся СЧЁТОМ, а вставка шла отдельным запросом. Между ними
 * было окно, в котором потолок ещё не помечен израсходованным, и параллельные запросы его
 * обходили: все видели одно и то же число и все вставляли. Кнопка «Добавить работника» в
 * кабинете не защищена от двойного клика, так что путь достижимый, а не умозрительный.
 *
 * Теперь счёт и вставка — в одной транзакции под advisory-замком карточки: ждёт только
 * та карточка, чей потолок проверяется, а разные карточки не мешают друг другу. Замок
 * держится до COMMIT/ROLLBACK, то есть утечки нет. Поведение для одного запроса прежнее:
 * потолок, длина имени, отказ при негодном идентификаторе.
 */
export async function addWorker(entryId: number, name: string): Promise<Worker | null> {
  // ⚠️ Длина имени — общим правилом (`MAX_WORKER_NAME`, `lib/form-limits.ts`): то же число
  // стоит в форме кабинета, и сервер, обрезав имя тихо, оставил бы человека с не тем
  // именем, которое он только что вписал.
  const clean = name.replace(/\s+/g, " ").trim().slice(0, MAX_WORKER_NAME);
  if (clean.length < 2) return null;
  // Тот же довод, что и в `removeWorker` ниже: значение, которое база не примет, не
  // должно до неё доходить.
  if (!isDbInt(entryId)) return null;
  const pool = trackPool();
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await takeAdvisoryLock(c, workerLockKey(entryId));
    const { rows: [cnt] } = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM market.worker WHERE entry_id = $1 AND active`, [entryId],
    );
    if (cnt.n >= MAX_WORKERS) {
      await c.query("ROLLBACK");
      return null;
    }
    const { rows: [w] } = await c.query<{ id: number }>(
      `INSERT INTO market.worker (entry_id, name) VALUES ($1, $2) RETURNING id`, [entryId, clean],
    );
    await c.query("COMMIT");
    return { id: w.id, name: clean, active: true };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Убрать — не удалить: голоса за него остаются в общем рейтинге, имя со страницы уходит.
 *
 * ⚠️ Идентификатор проверяется ЗДЕСЬ, а не только в роуте, и это не двойная проверка, а
 * разные обязанности: роут отвечает за ответ человеку, модуль — за запрос к базе. `NaN`
 * (или дробное число) в параметре типа `integer` — это не «такого работника нет», а ошибка
 * разбора базы: `неверный синтаксис для типа integer: "NaN"`. Она летела из модуля
 * необработанной, и `/api/cabinet` отвечал бы человеку 500 вместо «работник не найден».
 *
 * Модуль, который пишет в базу, не строит запрос из значения, которое база не примет.
 *
 * ⚠️ Проверка — ИМЕННО ТА, что в `lib/request-input.ts` (`isDbInt`), а не «целое число».
 * Здесь стояло своё `Number.isInteger`, и это был второй экземпляр правила: «целое» и
 * «целое, которое примет база» — разные вещи, потому что `integer` в PostgreSQL — 32 бита
 * со знаком, а `Number.isInteger(2147483648)` — истина. Такое значение уронило бы запрос
 * («целое вне диапазона») и ушло бы наружу пятисоткой. Теперь правило одно.
 */
export async function removeWorker(entryId: number, workerId: number): Promise<boolean> {
  if (!isDbInt(entryId) || !isDbInt(workerId)) return false;
  const r = await trackPool().query(
    `UPDATE market.worker SET active = false WHERE id = $1 AND entry_id = $2 AND active`, [workerId, entryId],
  );
  return (r.rowCount ?? 0) > 0;
}

export type RateResult = "ok" | "bad_stars" | "no_worker";

/**
 * Ответ на оценку — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Зачем владелец здесь, а не в компоненте. Это ФОРМА того, что сервер кладёт в ответ
 * `POST /api/rate`, и браузер берёт её отсюда (`components/RateWidget.tsx`).
 *
 * Что было. Форма ответа была написана ДВАЖДЫ: здесь — у модуля, который считает голос, и в
 * компоненте — у виджета, который его рисует. То есть контракт между сервером и браузером
 * имел два независимых текста, и TypeScript молчал: виджет принимал СВОЮ форму, поэтому
 * ответ сервера к нему не проверялся ничем.
 *
 * ⚠️ Успех — один и без подробностей: голос принят, и всё, что виджету нужно, он уже знает
 * (звёзды он выбрал сам). Всё остальное — отказ, и у него одна форма на продукт (поле
 * `error`, см. `lib/answer.ts`).
 *
 * ⚠️ Импорт — ТОЛЬКО ТИПОВОЙ (`import type`): модуль ходит в базу, а в браузер ему нельзя.
 */
export type RateAnswer = { ok: true };

/** Голос: за фирму (workerId 0) или за работника. Перезаписывает свой голос за день. */
export async function rate(
  entryId: number, workerId: number, installId: string, stars: number, now = new Date(),
): Promise<RateResult> {
  // ⚠️ Диапазон звёзд — общий (`MIN_STARS`/`MAX_STARS`, `lib/form-limits.ts`): сервер
  // отвергает голос вне диапазона, виджет рисует звёзды этого диапазона, а текст отказа
  // называет те же числа. Правило было написано в трёх местах и в трёх видах, и правка одной
  // части разъезжалась с остальными молча.
  if (!Number.isInteger(stars) || stars < MIN_STARS || stars > MAX_STARS) return "bad_stars";
  // Идентификаторы — те же, что база примет (см. `removeWorker`): ни `entry_id`, ни
  // `worker_id` не должны ронять запрос разбором параметра.
  if (!isDbInt(entryId) || !isDbInt(workerId)) return "no_worker";
  const pool = trackPool();
  if (workerId !== 0) {
    const { rows } = await pool.query(`SELECT 1 FROM market.worker WHERE id = $1 AND entry_id = $2 AND active`, [workerId, entryId]);
    if (rows.length === 0) return "no_worker";
  }
  await pool.query(
    `INSERT INTO market.rating (entry_id, worker_id, device_ref, day, stars)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (entry_id, worker_id, device_ref, day) DO UPDATE SET stars = EXCLUDED.stars, at = now()`,
    [entryId, workerId, deviceRef(installId), utcDay(now), stars],
  );
  return "ok";
}

export type WorkerStats = { id: number; name: string; avg: number; count: number };
export type RatingStats = {
  /** Среднее по всем голосам (фирма + работники), формула владельца. */
  avg: number;
  count: number;
  workers: WorkerStats[];
};

/** Агрегат за окно для набора записей; ключ — entry_id. Нет голосов — нет ключа. */
export async function ratingStats(
  entryIds: number[], now = new Date(), pool: Pool = trackPool(),
): Promise<Map<number, RatingStats>> {
  const out = new Map<number, RatingStats>();
  if (entryIds.length === 0) return out;
  const since = dayBefore(now, RATING_WINDOW_DAYS);
  const { rows } = await pool.query<{ entry_id: number; avg: string; n: string }>(
    `SELECT entry_id, avg(stars)::text AS avg, count(*)::text AS n
       FROM market.rating WHERE entry_id = ANY($1) AND day >= $2 GROUP BY entry_id`,
    [entryIds, since],
  );
  for (const r of rows) out.set(r.entry_id, { avg: Number(r.avg), count: Number(r.n), workers: [] });
  const w = await pool.query<{ entry_id: number; id: number; name: string; avg: string | null; n: string }>(
    `SELECT w.entry_id, w.id, w.name, avg(r.stars)::text AS avg, count(r.stars)::text AS n
       FROM market.worker w
       LEFT JOIN market.rating r ON r.worker_id = w.id AND r.day >= $2
      WHERE w.entry_id = ANY($1) AND w.active
      GROUP BY w.entry_id, w.id, w.name ORDER BY w.id`,
    [entryIds, since],
  );
  for (const r of w.rows) {
    const s = out.get(r.entry_id) ?? { avg: 0, count: 0, workers: [] };
    s.workers.push({ id: r.id, name: r.name, avg: r.avg ? Number(r.avg) : 0, count: Number(r.n) });
    out.set(r.entry_id, s);
  }
  return out;
}

export async function pruneRatings(pool: Pool, now = new Date()): Promise<number> {
  const { count } = await deleteOlderThan(
    pool,
    { table: "market.rating", olderThan: "day" },
    dayBefore(now, RATING_WINDOW_DAYS),
  );
  return count;
}

export async function ratingsReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["market.rating"]);
}

/** «★ 4,6 (12)» или null, если голосов нет. */
export function ratingLine(s: RatingStats | undefined): string | null {
  if (!s || s.count === 0) return null;
  return `★ ${s.avg.toFixed(1).replace(".", ",")} (${s.count})`;
}
