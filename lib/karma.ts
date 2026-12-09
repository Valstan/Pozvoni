// Карма справочника — решение владельца 2026-09-10: «у каждой организации и у каждого
// номера сделать плюс-минус, пока чтобы плюсовали и минусовали без авторизации, чтобы
// начать жизнь сайта хотя бы».
//
// Чем карма отличается от двух соседних механизмов, которые уже есть:
//  • crowd.signal («дозвонились?») — факт о попытке звонка, живёт 90 суток, отвечает на
//    вопрос «номер вообще живой?»;
//  • market.rating (звёзды 1–5) — оценка качества, только карточкам с кабинетом, потому
//    что звёзды получает тот, кому есть чем ответить;
//  • karma (±) — мнение, у ЛЮБОЙ опубликованной карточки и у каждого её номера. Это то,
//    что можно поставить, ничего не покупая и никуда не входя.
//
// Что удерживает от накрутки без авторизации: первичный ключ (запись, номер, устройство).
// Сколько ни жми — строка одна. Повтор тем же знаком отзывает голос, противоположным —
// меняет; в обоих случаях сумма двигается на единицу, а не растёт.
//
// Персональных данных здесь нет по построению: ни номера голосующего, ни его адреса, ни
// аккаунта. Устройство представлено псевдонимом device_ref — тем же HMAC, что у
// краудсигналов: дамп базы не отвечает «какое это устройство», но повтор с того же
// устройства виден, и этого достаточно правилу «один голос».

import type { Pool } from "pg";
import { trackPool } from "./track-db.ts";
import { relationsReady } from "./schema-ready.ts";
import { deviceRef } from "./crowd-signals.ts";
import { ORG_KEY, phoneKey, isRealPhone } from "./phone-key.ts";
import { isDbInt } from "./request-input.ts";
import { takeAdvisoryLock } from "./advisory-lock.ts";
// ⚠️ Срок жизни голоса — у владельца сроков (`lib/retention-limits.ts`): человек читает его
// на странице «Ваши данные», и число обязано совпадать с тем, по которому регламент гасит
// голоса. Отдельное имя при том же числе, что и окно рейтинга: это два разных правила.
import { KARMA_RETENTION_DAYS } from "./retention-limits.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import { daysBefore, deleteOlderThan } from "./retention-cut.ts";

export type Vote = -1 | 1;

export type KarmaCount = { up: number; down: number };
/** Карма карточки: организация целиком плюс по номерам, ключ — `phoneKey`. */
export type EntryKarma = { org: KarmaCount; phones: Map<string, KarmaCount> };

export type VoteResult = "set" | "cleared" | "bad_target";

/**
 * Ответ на голос — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Зачем владелец здесь, а не в компоненте. Это ФОРМА того, что сервер кладёт в ответ
 * `POST /api/karma`, и браузер берёт её отсюда (`components/KarmaVote.tsx`).
 *
 * Что было. Форма ответа была написана ДВАЖДЫ: здесь — у модуля, который считает итог, и в
 * компоненте — у виджета, который его рисует. То есть контракт между сервером и браузером
 * имел два независимых текста, и TypeScript молчал: виджет принимал СВОЮ форму, поэтому
 * ответ сервера к нему не проверялся ничем.
 *
 * ⚠️ `state` — 0, 1 или −1: голос снят, плюс или минус. Итог (`up`/`down`) — серверный: его
 * считает только сервер, и виджет своего счёта не ведёт (см. `lib/karma-client.ts`).
 *
 * ⚠️ Импорт — ТОЛЬКО ТИПОВОЙ (`import type`): модуль ходит в базу, а в браузер ему нельзя;
 * типовая импортация стирается сборщиком целиком, то есть контракт в браузер приезжает, а
 * модуль — нет.
 */
export type KarmaAnswer = {
  ok: true;
  /** Голос человека: 0 — голоса нет, 1 — плюс, −1 — минус. */
  state: 0 | 1 | -1;
  /** Итог по карточке: сколько «+» и сколько «−». */
  up: number;
  down: number;
};

/**
 * Ключ advisory-замка голоса: тройка (карточка, номер, устройство).
 *
 * ⚠️ Зачем отдельная функция, а не строка в запросе. Замок — часть ПРАВИЛА «один голос,
 * один знак», и правило проверяется гейтом (`check:track`), а гейт должен держать тот же
 * ключ, что и модуль. Если бы ключ был строкой внутри `vote`, гейт не смог бы взять его и
 * доказать, что чтение и запись идут под одним замком, — а проверка, которая не может
 * доказать главное, хуже отсутствующей. Тот же приём, что у `workerLockKey` в
 * `lib/ratings.ts`.
 *
 * Ключ — строка: `phone_key` состоит из цифр и «+», а `entry_id` — число, поэтому склейка
 * однозначна. Хеш берёт база (`hashtextextended`), как и у остальных замков проекта.
 */
export function karmaLockKey(entryId: number, phoneKeyValue: string, deviceRefValue: Buffer): string {
  return `karma:${entryId}:${phoneKeyValue}:${deviceRefValue.toString("hex")}`;
}

/**
 * Поставить, поменять или отозвать голос.
 *
 * Повторное нажатие ТОЙ ЖЕ кнопки — отзыв (`cleared`), а не второй голос. Это не
 * украшение: без отзыва человек, ткнувший минус случайно, не может ничего исправить, и
 * единственный доступный ему ход — уйти. Возвращаемое значение говорит клиенту, что
 * именно случилось, чтобы он не гадал по своему локальному состоянию.
 *
 * ⚠️ Чтение голоса и запись — ОДНА транзакция под advisory-замком по тройке
 * (карточка, номер, устройство).
 *
 * Раньше это были три отдельных запроса: прочитать голос, потом удалить или записать.
 * Между ними — окно, в котором голос ещё не переключён, и это окно обходилось ПАРАЛЛЕЛЬНЫМИ
 * запросами с одного устройства. Два исхода, и оба — потеря голоса:
 *
 *  • два одинаковых нажатия (знак тот же): оба прочитали «голоса нет», оба записали — и
 *    голос остался ПОСТАВЛЕННЫМ, хотя по правилу повтор тем же знаком его ОТЗЫВАЕТ. То
 *    есть человек, снявший палец с кнопки, увидел бы «+1» и ушёл, думая, что отозвал;
 *  • два разных знака: один запрос успел записать «−1», а другой (увидевший старое «+1»)
 *    удалил строку — и голос пропал совсем, то есть человек нажал «минус» и не получил
 *    ничего, а счёт на карточке уехал не туда.
 *
 * Замок ждёт только то устройство, чей голос переключается, а разные устройства и разные
 * карточки не мешают друг другу. Замок держится до конца транзакции, то есть до
 * COMMIT/ROLLBACK — утечки нет. Поведение для одного запроса прежнее: поставить, сменить
 * знак, отозвать.
 */
export async function vote(
  entryId: number,
  rawPhone: string,
  installId: string,
  value: Vote,
  pool: Pool = trackPool(),
): Promise<VoteResult> {
  const key = rawPhone ? phoneKey(rawPhone) : ORG_KEY;
  // Номер, из которого нормализация ничего не извлекла («по договору»), не должен
  // молча слиться с часовым организации и утащить её карму.
  //
  // ⚠️ Признак «поле без цифр — не номер» — общий (`isRealPhone`, `lib/phone-key.ts`), а не
  // сравнение ключа с `ORG_KEY`: копия правила стояла здесь третьей по счёту, и гейт её не
  // видел. Правка признака в `lib/phone-key.ts` ничего не сказала бы этому месту.
  if (rawPhone && !isRealPhone(rawPhone)) return "bad_target";

  const ref = deviceRef(installId);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await takeAdvisoryLock(c, karmaLockKey(entryId, key, ref));
    const { rows } = await c.query<{ vote: number }>(
      `SELECT vote FROM crowd.karma WHERE entry_id = $1 AND phone_key = $2 AND device_ref = $3`,
      [entryId, key, ref],
    );

    if (rows[0]?.vote === value) {
      await c.query(
        `DELETE FROM crowd.karma WHERE entry_id = $1 AND phone_key = $2 AND device_ref = $3`,
        [entryId, key, ref],
      );
      await c.query("COMMIT");
      return "cleared";
    }

    await c.query(
      `INSERT INTO crowd.karma (entry_id, phone_key, device_ref, vote)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (entry_id, phone_key, device_ref)
         DO UPDATE SET vote = EXCLUDED.vote, at = now()`,
      [entryId, key, ref, value],
    );
    await c.query("COMMIT");
    return "set";
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Подсчёт голосов — ОДИН кусок SQL на оба чтения итога.
 *
 * ⚠️ Зачем так. Итог кармы («сколько плюсов и сколько минусов») — ПРАВИЛО, и оно было
 * написано дважды: здесь (набор карточек, `karmaStats`) и в клиенте (виджет сам пересчитывал
 * итог при нажатии — `components/KarmaVote.tsx`). Копия в клиенте разошлась с серверной и
 * показывала число, которого в базе нет. Теперь правило одно и оно у сервера, а клиент
 * берёт итог из ответа на голос (`lib/karma-client.ts`).
 *
 * Два чтения — одно выражение: что считается плюсом и что минусом, должно быть написано
 * один раз, иначе правка одного чтения тихо разъедется с другим.
 */
const TALLY_COLUMNS = `count(*) FILTER (WHERE vote = 1)::text  AS up,
                       count(*) FILTER (WHERE vote = -1)::text AS down`;

/**
 * Итог голосов по ОДНОЙ паре «карточка, номер» — то, что показывает виджет.
 *
 * ⚠️ Сервер — единственный, кто умеет этот итог считать: он один видит строки `crowd.karma`.
 * Клиент знает только свой голос и общий счёт на момент отрисовки, — досчитать он может
 * лишь догадкой, а догадка расходится с базой (см. `lib/karma-client.ts`).
 *
 * Идентификатор проверяется ЗДЕСЬ, а не только в роуте, по тому же правилу, что у
 * `removeWorker` и `rate` (`lib/request-input.ts`): значение, которое база не примет, не
 * должно до неё доходить.
 */
export async function karmaTally(
  entryId: number,
  phoneKeyValue: string,
  pool: Pool = trackPool(),
): Promise<KarmaCount> {
  if (!isDbInt(entryId)) return { up: 0, down: 0 };
  const { rows } = await pool.query<{ up: string; down: string }>(
    `SELECT ${TALLY_COLUMNS} FROM crowd.karma WHERE entry_id = $1 AND phone_key = $2`,
    [entryId, phoneKeyValue],
  );
  return { up: Number(rows[0]?.up ?? 0), down: Number(rows[0]?.down ?? 0) };
}

/** Карма набора карточек. Ключ — entry_id; карточки без единого голоса ключа не получают. */
export async function karmaStats(
  entryIds: number[],
  pool: Pool = trackPool(),
): Promise<Map<number, EntryKarma>> {
  const out = new Map<number, EntryKarma>();
  if (entryIds.length === 0) return out;

  const { rows } = await pool.query<{
    entry_id: number;
    phone_key: string;
    up: string;
    down: string;
  }>(
    `SELECT entry_id, phone_key, ${TALLY_COLUMNS}
       FROM crowd.karma
      WHERE entry_id = ANY($1)
      GROUP BY entry_id, phone_key`,
    [entryIds],
  );

  for (const r of rows) {
    const slot = out.get(r.entry_id) ?? { org: { up: 0, down: 0 }, phones: new Map() };
    const count = { up: Number(r.up), down: Number(r.down) };
    if (r.phone_key === ORG_KEY) slot.org = count;
    else slot.phones.set(r.phone_key, count);
    out.set(r.entry_id, slot);
  }
  return out;
}

export async function pruneKarma(pool: Pool, now = new Date()): Promise<number> {
  const { count } = await deleteOlderThan(
    pool,
    { table: "crowd.karma", olderThan: "at" },
    daysBefore(now, KARMA_RETENTION_DAYS),
  );
  return count;
}

export async function karmaReady(pool: Pool = trackPool()): Promise<boolean> {
  return relationsReady(pool, ["crowd.karma"]);
}

/** «+4 −1» или null, если не голосовал никто. */
export function karmaLine(c: KarmaCount | undefined): string | null {
  if (!c || (c.up === 0 && c.down === 0)) return null;
  return `+${c.up} −${c.down}`;
}
