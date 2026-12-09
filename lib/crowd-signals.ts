// Краудсигналы по номерам — спринт 5: «дозвонились?», «не ответил», «цена не та».
//
// Что это даёт справочнику: номер, по которому месяц никто не дозванивается, — мёртвый
// номер, и посетителю лучше знать это до звонка. Цена, с которой «не совпадает» несколько
// разных устройств, — повод персоналу перепроверить карточку.
//
// Что это НЕ даёт: рейтинга, отзывов, текста. Только счётчики, только о бизнесе.

import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { trackPool } from "./track-db.ts";
import { relationsReady } from "./schema-ready.ts";
import { utcDay } from "./day.ts"; // общий примитив календарной даты, единственный экземпляр
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { dayBefore, daysBefore, deleteOlderThan } from "./retention-cut.ts";
import { plural, daysText } from "./plural.ts"; // общее правило множественного числа, единственный экземпляр
// ⚠️ Сроки отметок — у владельца сроков (`lib/retention-limits.ts`): окно агрегата человек
// читает в подписи блока «быстрого набора», а срок жизни строки — на странице «Ваши данные»,
// и оба обязаны совпадать с числами регламента.
import { CROWD_WINDOW_DAYS, SIGNAL_RETENTION_DAYS } from "./retention-limits.ts";

export type Outcome = "unknown" | "answered" | "no_answer";
const OUTCOME_CODE: Record<Outcome, number> = { unknown: 0, answered: 1, no_answer: 2 };

/**
 * Ответ `POST /api/signal` — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Формы ответа не было нигде: роут отдавал `{ ok: true }` по памяти — `NextResponse.json()`
 * принимает `any`, то есть TypeScript тело НЕ проверял вовсе. Поле успеха можно было назвать
 * не тем, положить не-строкой или забыть — и человек узнал бы об этом только глазами, то
 * есть на живом человеке.
 *
 * ⚠️ Браузер тело успеха НЕ читает (`components/CallPhones.tsx` смотрит лишь на `ok`/`error`),
 * и потому контракт берёт только сервер: форма нужна для того, чтобы тело собиралось ПО
 * форме, а не по памяти.
 */
export type SignalAnswer = {
  /** Успех. */
  ok: true;
};

/**
 * Псевдоним устройства: HMAC от install_id с ключом приложения. Не сам install_id — он
 * не должен лежать в базе в открытом виде (M0.A §6.2.2), и не голый SHA-256 — тот
 * обратим перебором по утёкшему списку идентификаторов.
 */
export function deviceRef(installId: string): Buffer {
  const key = process.env.PAYLOAD_SECRET;
  if (!key) throw new Error("PAYLOAD_SECRET не задан — псевдоним устройства не построить");
  return createHmac("sha256", key).update(`crowd:${installId}`).digest();
}

/** Звонок по номеру: строка на сегодня появляется (или остаётся) с outcome «неизвестно». */
export async function recordCall(entryId: number, installId: string, now = new Date()): Promise<void> {
  await trackPool().query(
    `INSERT INTO crowd.signal (entry_id, device_ref, day)
     VALUES ($1, $2, $3)
     ON CONFLICT (entry_id, device_ref, day) DO UPDATE SET updated_at = now()`,
    [entryId, deviceRef(installId), utcDay(now)],
  );
}

/**
 * Ответ на «дозвонились?». Перезаписывает СВОЮ строку за день: передумал — последнее слово
 * верное, а второй голос не появляется.
 */
export async function recordAnswer(
  entryId: number,
  installId: string,
  outcome: Outcome,
  priceMismatch: boolean,
  now = new Date(),
): Promise<void> {
  await trackPool().query(
    `INSERT INTO crowd.signal (entry_id, device_ref, day, outcome, price_mismatch)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (entry_id, device_ref, day)
       DO UPDATE SET outcome = EXCLUDED.outcome, price_mismatch = EXCLUDED.price_mismatch,
                     updated_at = now()`,
    [entryId, deviceRef(installId), utcDay(now), OUTCOME_CODE[outcome], priceMismatch],
  );
}

export type EntryStats = {
  /** Звонков (строк) за окно — одно устройство в день считается один раз. */
  calls: number;
  /** Из них «не ответили». */
  noAnswer: number;
  /** Устройств, отметивших «цена не совпадает». */
  priceMismatch: number;
};

/**
 * Агрегат за окно для набора записей. Ключ — entry_id. Отсутствие в карте = нулей.
 *
 * ⚠️ «Цена не совпала» считается ПО УСТРОЙСТВАМ, а не по строкам. Строка уникальна по
 * `(entry_id, device_ref, day)`, поэтому одно и то же устройство, отметившее «цена не
 * совпала» в трёх разных днях, давало три строки — и подпись на карточке обещала трём
 * разным людям, что «цена не совпала у 3». На деле это был один человек с одним
 * телефоном, и правда была «у 1».
 *
 * Считать надо было `count(DISTINCT device_ref) FILTER (WHERE price_mismatch)` — ровно так,
 * как это уже сделано в `entryReach` рядом, где разница между строками и устройствами
 * расписана. Звонки и «не ответили» остаются строками: это подмножества «звонков», и
 * слово «из них» в подписи означает именно строки.
 */
export async function entryStats(
  entryIds: number[],
  now = new Date(),
  pool: Pool = trackPool(),
): Promise<Map<number, EntryStats>> {
  const out = new Map<number, EntryStats>();
  if (entryIds.length === 0) return out;
  const since = dayBefore(now, CROWD_WINDOW_DAYS);
  const { rows } = await pool.query<{ entry_id: number; calls: string; no_answer: string; price: string }>(
    `SELECT entry_id,
            count(*)::text AS calls,
            count(*) FILTER (WHERE outcome = 2)::text AS no_answer,
            count(DISTINCT device_ref) FILTER (WHERE price_mismatch)::text AS price
       FROM crowd.signal
      WHERE entry_id = ANY($1) AND day >= $2
      GROUP BY entry_id`,
    [entryIds, since],
  );
  for (const r of rows) {
    out.set(r.entry_id, { calls: Number(r.calls), noAnswer: Number(r.no_answer), priceMismatch: Number(r.price) });
  }
  return out;
}

export type EntryReach = { devices: number; answered: number; noAnswer: number };

/**
 * Охват записи за окно: сколько РАЗНЫХ устройств, а не сколько строк.
 *
 * Отличие от `entryStats` существенное и не косметическое. Строка уникальна по
 * `(entry_id, device_ref, day)`, поэтому одно устройство, звонящее месяц подряд, даёт
 * тридцать строк и одно устройство. Для карточки верны строки («12 звонков за месяц»); для
 * ВИТРИНЫ верны устройства — это та величина, которую нельзя накрутить, не собрав тридцать
 * разных телефонов.
 *
 * ⚠️ `answered` считается отдельно и именно он решает место в витрине. Причина —
 * замкнутый круг, который иначе получается: витрина показывает номер, тап по нему пишет
 * строку в `crowd.signal`, строка поднимает счётчик, счётчик держит номер в витрине. Так
 * список стал бы самоподдерживающимся и владельцу нечем было бы ответить бизнесу,
 * спросившему «почему не я». Строка с `outcome = 0` создаётся САМИМ нажатием, а
 * `outcome = 1` ставит человек рукой, ответив «Да» на вопрос «дозвонились?». Круг
 * разрывается там, где нужен второй, осознанный жест.
 */
export async function entryReach(
  entryIds: number[],
  now = new Date(),
  pool: Pool = trackPool(),
): Promise<Map<number, EntryReach>> {
  const out = new Map<number, EntryReach>();
  if (entryIds.length === 0) return out;
  const since = dayBefore(now, CROWD_WINDOW_DAYS);
  const { rows } = await pool.query<{
    entry_id: number; devices: string; answered: string; no_answer: string;
  }>(
    `SELECT entry_id,
            count(DISTINCT device_ref)::text                                AS devices,
            count(DISTINCT device_ref) FILTER (WHERE outcome = 1)::text     AS answered,
            count(DISTINCT device_ref) FILTER (WHERE outcome = 2)::text     AS no_answer
       FROM crowd.signal
      WHERE entry_id = ANY($1) AND day >= $2
      GROUP BY entry_id`,
    [entryIds, since],
  );
  for (const r of rows) {
    out.set(r.entry_id, {
      devices: Number(r.devices),
      answered: Number(r.answered),
      noAnswer: Number(r.no_answer),
    });
  }
  return out;
}

/** Регламент: строки старше срока удаляются. Возвращает число удалённых. */
export async function pruneCrowdSignals(pool: Pool, now = new Date()): Promise<number> {
  // ⚠️ Форма удаления — у владельца (`deleteOlderThan`, `lib/retention-cut.ts`): прежде этот
  // `DELETE` был написан здесь руками, а граница считалась руками же.
  const { count } = await deleteOlderThan(
    pool,
    { table: "crowd.signal", olderThan: "day" },
    dayBefore(now, SIGNAL_RETENTION_DAYS),
  );
  return count;
}

/** Есть ли схема (миграция могла ещё не примениться, страница не должна падать). */
export async function crowdReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["crowd.signal"]);
}

/** Человеческая строка для карточки; null — показывать нечего. */
export function statsLine(s: EntryStats | undefined): string | null {
  if (!s || s.calls === 0) return null;
  const parts = [`${s.calls} ${plural(s.calls, "звонок", "звонка", "звонков")}`];
  if (s.noAnswer > 0) parts.push(`${s.noAnswer} без ответа`);
  if (s.priceMismatch > 0) parts.push(`цена не совпала у ${s.priceMismatch}`);
  // ⚠️ Окно агрегата — из владельца сроков (`lib/retention-limits.ts`), а не написано
  // руками: строка на карточке обещает человеку период, и регламент считает по нему же.
  // Раньше здесь стояло «за месяц: …» — и правка окна оставила бы карточку враньём.
  return `за ${daysText(CROWD_WINDOW_DAYS)}: ${parts.join(", ")}`;
}
