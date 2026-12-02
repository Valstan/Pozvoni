import { randomBytes } from "node:crypto";
import { trackPool } from "./track-db.ts";
import { ensurePartitions } from "./track-maintenance.ts";
import { utcDay } from "./day.ts"; // общий примитив календарной даты (`day` всех точек поездки)
import { isDbInt } from "./request-input.ts";
import { MAX_BATCH } from "./track-limits.ts";
import {
  currentEpoch,
  equalSecret,
  installRef,
  newTripKey,
  secretHash,
  sealPoint,
  unwrapTripKey,
  wrapTripKey,
  type TrackPoint,
} from "./track-crypto.ts";

// Операции над поездкой: старт, приём пачки точек, завершение.
//
// Живут отдельно от HTTP-обвязки, чтобы их можно было прогнать проверкой без поднятия
// сервера — schema и логика приёма проверяются в scripts/check-track.mjs.

/**
 * Больше одной пачки за раз принимать незачем: клиент шлёт десятки точек, не тысячи.
 *
 * ⚠️ Предел живёт в `lib/track-limits.ts` — одном чистом месте, откуда его берут и
 * сервер, и клиент (там, где очередь режется на пачки).
 *
 * ⚠️ Раньше предел ещё и ПЕРЕЭКСПОРТИРОВАлся отсюда, и второй путь импорта был не
 * только лишним, но и вредным: гейт `check-track.mjs` брал предел пачки именно отсюда
 * (`trips.MAX_BATCH`), то есть гейт зависел от того, что лишний путь жив, — и правка
 * границы разъезжалась бы с гейтом, а не с потребителем. Теперь у границы один
 * владелец и один путь импорта, и это проверяет гейт `check:brain` (§5.23).
 */

export type TripHandle = {
  tripId: number;
  day: string;
  startedAt: string;
  writeToken: string;
};

/**
 * Начать поездку.
 *
 * Ключ поездки случайный и заворачивается мастер-ключом эпохи: при ротации мастера
 * достаточно перезавернуть строку поездки, не трогая ни одной строки точки.
 */
export async function startTrip(installId: string, now = new Date()): Promise<TripHandle> {
  const pool = trackPool();

  // Партиция на сегодня гарантируется ЗДЕСЬ, а не только регламентом.
  //
  // Обычно её создаёт регламент на 14 суток вперёд. Но если он однажды не отработал,
  // вставка точки падает жёстко («для строки не найдена секция») — и падает она посреди
  // поездки, у человека, который уже едет. Проверка это и поймала. Вызов идемпотентен
  // (CREATE TABLE IF NOT EXISTS) и стоит трёх запросов на поездку, которых в сутки единицы.
  //
  // Если партиции нет, честнее упасть на старте: человек ещё никуда не поехал.
  await ensurePartitions(pool, now, { log: false });

  const epoch = currentEpoch();
  const tripKey = newTripKey();
  const writeToken = randomBytes(32).toString("base64url");
  const day = utcDay(now);

  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // trip_key_wrapped заворачивается по trip_id, а его до вставки нет — поэтому строка
    // создаётся, id получается из RETURNING, и ключ заворачивается вторым шагом в той же
    // транзакции. Пустой bytea промежуточным значением виден только внутри неё.
    const { rows: [row] } = await c.query<{ id: number }>(
      `INSERT INTO track.trip
         (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch, write_token_hash)
       VALUES ($1, $2, $3, $4, '\\x'::bytea, $5, $6)
       RETURNING id`,
      [installRef(installId), randomBytes(16), now, day, epoch, secretHash(writeToken)],
    );
    await c.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`, [
      row.id,
      wrapTripKey(tripKey, row.id, epoch),
    ]);
    await c.query("COMMIT");
    return { tripId: row.id, day, startedAt: now.toISOString(), writeToken };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export type TripRow = {
  id: number;
  day: string;
  started_at: Date;
  state: number;
  trip_key_wrapped: Buffer;
  key_epoch: number;
  write_token_hash: Buffer | null;
  /** Живой показ трассы — включает сам пассажир (§5.2). */
  live_share: boolean;
};

/**
 * Право записи поездки — предъявленный токен.
 *
 * Токен записи — единственный способ опереться на пассажира, когда сессии нет: поездка
 * живёт часами, а сессия может истечь по дороге. В базе лежит не токен, а его SHA-256
 * (`secretHash` — общий примитив с verifier'ом ссылки).
 *
 * Возвращает саму строку поездки, а не «да/нет»: читателю этой строки нужны и её свойства
 * (например, включён ли живой показ), и второй запрос за той же строкой был бы вторым
 * экземпляром одного и того же чтения.
 */
export async function authorizeTrip(tripId: number, writeToken: string): Promise<TripRow | null> {
  const { rows } = await trackPool().query<TripRow>(
    `SELECT id, day, started_at, state, trip_key_wrapped, key_epoch, write_token_hash, live_share
       FROM track.trip WHERE id = $1`,
    [tripId],
  );
  const t = rows[0];
  if (!t?.write_token_hash) return null;
  // Сравнение без утечки по времени — `equalSecret` (общий примитив с verifier'ом ссылки).
  return equalSecret(secretHash(writeToken), t.write_token_hash) ? t : null;
}

/**
 * То же право, но только «да/нет» — для ссылок, чата и номера для связи.
 *
 * Отдельная функция не из-за другой логики, а потому что строка поездки нужна не всем:
 * половине путей достаточно ответа. Логика проверки при этом одна — `authorizeTrip` выше.
 */
export async function authorizeWrite(tripId: number, writeToken: string): Promise<boolean> {
  return (await authorizeTrip(tripId, writeToken)) !== null;
}

export type IngestResult =
  | { ok: true; accepted: number; total: number }
  | { ok: false; reason: "not_found" | "closed" | "too_many" | "bad_seq" };

/**
 * Принять пачку точек. Идемпотентно: повтор той же пачки не создаёт дублей, досылка с
 * перекрытием вставляет только новое (`ON CONFLICT (day, trip_id, seq) DO NOTHING`).
 *
 * Точки шифруются здесь, в приложении: в СУБД летит только `bytea`. Это важно не из
 * педантизма — при включённом `log_min_duration_statement` bind-параметры пишутся в лог
 * сервера целиком, и лог стал бы теневой копией горячего слоя, не покрытой правилом
 * «только DROP партиции».
 */
export async function ingestPoints(
  tripId: number,
  writeToken: string,
  points: { seq: number; point: TrackPoint }[],
): Promise<IngestResult> {
  if (points.length === 0) return { ok: true, accepted: 0, total: 0 };
  if (points.length > MAX_BATCH) return { ok: false, reason: "too_many" };

  // ⚠️ Порядковый номер точки — целое `integer` в базе (`track.point.seq`), и тот же
  // номер входит в AAD как 32-битное поле. Значение вне диапазона int4 база не примет
  // («целое вне диапазона»), а исключение ушло бы из роута наружу пятисоткой.
  //
  // Проверка здесь, а не только в роуте: модуль, который пишет в базу, не строит запрос
  // из значения, которое база не примет. Роут отсекает такое раньше — но и модуль обязан.
  if (points.some((p) => !isDbInt(p.seq) || p.seq < 0)) return { ok: false, reason: "bad_seq" };

  const t = await authorizeTrip(tripId, writeToken);
  if (!t) return { ok: false, reason: "not_found" };
  // В закрытую поездку не дописывают: окно досылки закрывается вместе со свёрткой, и
  // точка, приехавшая после неё, не попала бы в холодный слой и исчезла бы с партицией.
  if (t.state !== 0) return { ok: false, reason: "closed" };

  const key = unwrapTripKey(t.trip_key_wrapped, t.id, t.key_epoch);
  const startedMs = t.started_at.getTime();

  const values: string[] = [];
  const params: unknown[] = [];
  for (const { seq, point } of points) {
    params.push(t.day, t.id, seq, sealPoint(key, t.id, seq, startedMs, point));
    const n = params.length;
    values.push(`($${n - 3}, $${n - 2}, $${n - 1}, $${n})`);
  }

  const pool = trackPool();
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const ins = await c.query(
      `INSERT INTO track.point (day, trip_id, seq, pt) VALUES ${values.join(",")}
       ON CONFLICT (day, trip_id, seq) DO NOTHING`,
      params,
    );
    // Счётчики поездки: ни один из них не проиндексирован — иначе каждое обновление ломало
    // бы HOT-update и плодило мёртвые версии строки в таблице, которую нечем ужать.
    const maxSeq = Math.max(...points.map((p) => p.seq));
    const { rows: [tot] } = await c.query<{ n: string }>(
      `UPDATE track.trip
          SET last_point_at = now(),
              point_count = point_count + $2,
              seq_max = GREATEST(seq_max, $3)
        WHERE id = $1
      RETURNING point_count::text AS n`,
      [t.id, ins.rowCount ?? 0, maxSeq],
    );
    await c.query("COMMIT");
    return { ok: true, accepted: ins.rowCount ?? 0, total: Number(tot.n) };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Причина завершения. `user` — нажал человек; `idle` — таймер клиента после неподвижности
 * и трёх неотвеченных напоминаний.
 *
 * Различие несёт смысл, а не отчётность: `idle` может означать не «забыл выключить», а
 * «что-то случилось», и это единственный признак, по которому спринт 4 сможет решать,
 * поднимать ли тревогу. Постфактум их не отличить — трасса у обеих одинаковая.
 */
export type FinishReason = "user" | "idle";

export async function finishTrip(
  tripId: number,
  writeToken: string,
  reason: FinishReason = "user",
  now = new Date(),
): Promise<{ ok: boolean }> {
  const t = await authorizeTrip(tripId, writeToken);
  if (!t) return { ok: false };
  await trackPool().query(
    `UPDATE track.trip SET state = 1, ended_at = $2, finish_reason = $3
      WHERE id = $1 AND state = 0`,
    [t.id, now, reason],
  );
  return { ok: true };
}
