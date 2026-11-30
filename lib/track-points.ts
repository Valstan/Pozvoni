import type { Pool } from "pg";
import { openPoint, unwrapTripKey, type TrackPoint } from "./track-crypto.ts";

// Чтение точек поездки — ОДИН экземпляр на все места, где точки достают из базы.
//
// ⚠️ Правило одно и оно же везде: ПОВРЕЖДЁННАЯ ТОЧКА ПРОПУСКАЕТСЯ, а не роняет чтение.
// Прежде это правило было написано дважды, и написано по-разному:
//
//   • `lib/track-share.ts` (страница поездки) — ловил ошибку расшифровки по точке и
//     пропускал её: «повреждённая точка — пропускаем, не роняем страницу»;
//   • `lib/track-maintenance.ts` (свёртка) — расшифровывал точки одним `map` без защиты,
//     и одна битая точка бросала исключение из всего прогона.
//
// Разъезд был дорогим именно во втором месте: свёртка стоит В НАЧАЛЕ регламента, падение
// на ней отменяло удаление сырья по возрасту, погашение свёрнутых трасс и все прочие
// чистки — то есть обещание срока хранения переставало исполняться целиком из-за одной
// строки в одной таблице.
//
// Расхождение между копиями одного модуля — это ровно тот класс, который линза называет
// «правка в одном ломает другой, а по diff'у это не видно». Правило теперь одно, и оно
// живёт здесь.

/** Та строка поездки, из которой нужны точки. */
export type TripPointsRow = {
  id: number;
  /** Дата поездки в UTC (`YYYY-MM-DD`) — по ней выбирается партиция. */
  day: string;
  /** Время старта: входит в AAD, поэтому должно совпадать с тем, чем шифровали. */
  started_at: Date | string;
  trip_key_wrapped: Buffer;
  key_epoch: number;
};

export type TripPoints = {
  /** Ключ поездки: тот, кто шифрует обратно (свёртка), берёт его отсюда. */
  key: Buffer;
  /** Прочитанные точки, по порядку `seq`. */
  points: TrackPoint[];
  /** Сколько точек не удалось расшифровать — их видно, а не «списали в молоко». */
  damaged: number;
};

/**
 * Прочитать точки поездки.
 *
 * Ошибку расшифровки ТОЧКИ переживаем, ошибку ключа поездки — нет: если ключ не
 * подошёл, не расшифруется ни одна точка, и это не «повреждённая точка», а другая
 * история (не подан мастер-ключ эпохи). Её вызывающий разбирает сам.
 */
export async function readTripPoints(
  q: { query: Pool["query"] },
  trip: TripPointsRow,
): Promise<TripPoints> {
  const key = unwrapTripKey(trip.trip_key_wrapped, trip.id, trip.key_epoch);
  const startedMs = new Date(trip.started_at).getTime();
  const { rows } = await q.query<{ seq: number; pt: Buffer }>(
    `SELECT seq, pt FROM track.point WHERE day = $1 AND trip_id = $2 ORDER BY seq`,
    [trip.day, trip.id],
  );
  const points: TrackPoint[] = [];
  let damaged = 0;
  for (const row of rows) {
    try {
      points.push(openPoint(key, trip.id, row.seq, startedMs, row.pt));
    } catch {
      damaged += 1;
    }
  }
  return { key, points, damaged };
}
