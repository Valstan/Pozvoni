import type { Pool, PoolClient } from "pg";
import {
  currentEpoch,
  sealTripField,
  type TrackPoint,
// Импорт относительный, а не через алиас `@/`: этот модуль запускается не только Next, но
// и обычным node из scripts/check-track.mjs, а тот про алиасы tsconfig ничего не знает.
} from "./track-crypto.ts";
import { readTripPoints } from "./track-points.ts";
// Календарь — общий примитив (`lib/day.ts`): и «какая сегодня дата», и «момент начала суток».
import { utcDay, utcDayStart, utcDayStartOf } from "./day.ts"; // общий примитив календарной даты (единственный экземпляр)
// Изоляция очереди — общий примитив (`lib/queue-isolation.ts`): «отказ одного элемента —
// не отказ очереди». Правило одно на все уровни регламента (процедура, поездка, аккаунт).
import { isolateQueue, type QueueItem, type QueueResult } from "./queue-isolation.ts";
import { takeAdvisoryLockById } from "./advisory-lock.ts";
// ⚠️ Сроки, которые мы называем человеку, — у владельца сроков (`lib/retention-limits.ts`):
// автозакрытие поездки («сервер закроет её через 6 часов») и срок сырья («около 30 дней»)
// суть те же числа, по которым считает регламент. Числа прежние.
import { ABANDON_HOURS, RAW_RETENTION_DAYS } from "./retention-limits.ts";
// ⚠️ Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и где проходит срок, и форма
// удаления строки за ним. Раньше и то и другое было написано руками в каждом модуле отдельно.
import {
  daysAfter,
  daysBefore,
  daysSince,
  deleteOlderThan,
  hoursBefore,
} from "./retention-cut.ts";

// Регламент горячего и холодного слоёв: партиции вперёд, свёртка, автозакрытие, удаление
// по возрасту. Разбор решений — docs/TRIP_SCHEMA.md, требования — M0.A §3.
//
// Планировщик живёт в приложении, а не в pg_cron: наличие pg_cron на боевой конфигурации не
// проверено, а он требует правки конфигурации всего кластера, которым проект не
// распоряжается единолично. Все процедуры идемпотентны — планировщик взаимозаменяем.

/** Партиции недельные — решение владельца 2026-08-30 (M0.A §3.4). */
const PARTITION_DAYS = 7;
/** На сколько суток вперёд держим партиции. Больше двух периодов: см. TRIP_SCHEMA.md §3. */
const AHEAD_DAYS = 14;
/** Свёрнутая трасса — 6 месяцев (решение владельца 2026-08-30, M0.A §8.3). */
const FOLDED_RETENTION_DAYS = 183;
/** Свёртка на T+48 ч после закрытия — окно досылки с телефона, который был офлайн. */
const FOLD_DELAY_HOURS = 48;
/** Douglas–Peucker, eps 15 м (M0.A §2.4). В E7 на широте Малмыжа ≈ 1,35e-4 градуса. */
const DP_EPS_E7 = 1350;

/**
 * Класс advisory-замка свёртки.
 *
 * ⚠️ Замок УРОВНЯ ТРАНЗАКЦИИ (`pg_advisory_xact_lock`), а не сессии: он умирает вместе с
 * транзакцией, а не с соединением, и потому не может утечь в пул.
 *
 * Прежде здесь стоял `pg_advisory_lock` — замок уровня СЕССИИ, — а соединение после
 * прогона возвращается в пул. Если `pg_advisory_unlock` не прошёл (обрыв, таймаут
 * запроса), замок оставался на соединении НАВСЕГДА: advisory-замки перевзводятся в той же
 * сессии, то есть удерживались бы и дальше, а следующая свёртка той же поездки ждала бы
 * его — то есть регламент вставал бы целиком. Часовой тик держит ВСЕ обещания срока
 * (сырьё, чат, вызовы, карма, аккаунты), и висящий замок отменял их все разом.
 *
 * Замок защищает свёртку от свёртки: две одновременные свёртки одной поездки не должны
 * писать её дважды. Приём точек (`lib/track-trips.ts`) этот замок НЕ берёт — и раньше не
 * брал, хотя комментарий утверждал обратное. Брать ему незачем: свёртка достаётся только
 * по закрытой поездке (`state IN (1, 2)`), а закрытая поездка точки не принимает, — то
 * есть «окно досылки закрывается вместе со свёрткой» держит сам признак закрытия.
 */
export const TRIP_LOCK_CLASS = 0x7a1c;

/** Понедельник недели, в которую попадает дата, в UTC. */
function partitionStart(d: Date): Date {
  // ⚠️ Начало суток — общий примитив (`utcDayStart`, `lib/day.ts`), а не своя копия здесь.
  // Прежде стояло `new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))` —
  // ровно то же самое, написанное руками. Правило одно, а правка одной половины ничего бы
  // не сказала другой: «понедельник недели» посчитал бы по своему календарю, а «какая
  // сегодня дата» — по общему.
  const u = utcDayStart(d);
  const shift = (u.getUTCDay() + 6) % 7; // 0 = понедельник
  u.setUTCDate(u.getUTCDate() - shift);
  return u;
}

/**
 * Имя партиции — от понедельника, которым партиция начинается.
 *
 * ⚠️ Раньше здесь стоял свой `iso = (d) => d.toISOString().slice(0, 10)` — копия `utcDay`
 * из `lib/day.ts`. Копия была не случайной, но и не нужной: модуль и так живёт под тем же
 * правилом «один экземпляр общего примитива», что и все остальные, а `lib/day.ts` прямо
 * заявлял, что он «единственный экземпляр в продукте». Это было неправдой: правка
 * календаря в одном модуле разошлась бы с остальными молча — ровно тот класс, который
 * линза называет «правка в одном ломает другой, а по diff'у это не видно».
 */
const partName = (from: Date) => `point_${utcDay(from).replace(/-/g, "")}`;

async function logRun(c: PoolClient, job: string, ok: boolean, detail: unknown) {
  await c.query(
    `INSERT INTO track.maintenance_run (job, ok, detail) VALUES ($1, $2, $3)`,
    [job, ok, JSON.stringify(detail)],
  );
}

/**
 * Создать партиции на AHEAD_DAYS вперёд. Идемпотентно.
 *
 * Отсутствие партиции — не мелочь: вставка в день без партиции падает жёстко («для строки не
 * найдена секция»), то есть приём точек встаёт у человека, который уже едет. DEFAULT-партиции
 * при этом нет намеренно — при ней PostgreSQL запрещает DETACH CONCURRENTLY, и каждый
 * ретеншн-прогон блокировал бы приём (проверено, TRIP_SCHEMA.md §3).
 */
export async function ensurePartitions(
  pool: Pool,
  now: Date,
  opts: { log?: boolean } = {},
): Promise<string[]> {
  const c = await pool.connect();
  const made: string[] = [];
  try {
    let from = partitionStart(now);
    const until = daysAfter(now, AHEAD_DAYS);
    while (from <= until) {
      const to = daysAfter(from, PARTITION_DAYS);
      const name = partName(from);
      await c.query(
        `CREATE TABLE IF NOT EXISTS track.${name}
         PARTITION OF track.point FOR VALUES FROM ($1) TO ($2)`.replace("$1", `'${utcDay(from)}'`).replace("$2", `'${utcDay(to)}'`),
      );
      made.push(name);
      from = to;
    }
    // Старт поездки вызывает эту же функцию, и писать строку журнала на каждую поездку
    // незачем: журнал прогонов нужен, чтобы видеть работу расписания, а не трафик.
    if (opts.log !== false) await logRun(c, "ensure_partitions", true, { made });
    return made;
  } finally {
    c.release();
  }
}

/**
 * Границы партиций из каталога — ОДИН экземпляр на оба потребителя.
 *
 * ⚠️ Что здесь было. Верхняя граница партиции читалась регуляркой из `pg_get_expr` ДВАЖДЫ,
 * в одном файле: в `partitionRunwayDays` (запас партиций вперёд) и в `dropAgedPartitions`
 * (удаление по возрасту). Тела запросов совпадали до последней строки — это ровно тот
 * класс, который линза называет «правка в одном месте ничего не скажет остальным»: если
 * PostgreSQL поменяет написание границы в `pg_get_expr` (а он меняет его между версиями),
 * то одну из двух копий придётся чинить отдельно, а вторая продолжит читать NULL — то есть
 * молча решит, что «срок не вычислился» и партицию удалять нельзя, либо наоборот.
 *
 * Теперь и запрос каталога, и выражение границы написаны один раз, а оба потребителя
 * берут один и тот же список. Поведение прежнее: `partitionRunwayDays` по-прежнему отвечает
 * «сколько суток осталось» по самой дальней границе, `dropAgedPartitions` — по каждой
 * партиции отдельно.
 */
export type PartitionBound = { name: string; upper: string | null };

/** Выражение, достающее верхнюю границу партиции из её ограничения. */
const UPPER_EXPR = `(regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([0-9-]+)''\\)'))[1]`;

/**
 * Каталог партиций `track.point` с прочитанными верхними границами.
 *
 * Принимает и пул, и отдельное соединение — тем же приёмом, что и `tripKey` в
 * `lib/track-chat.ts`: читать границы можно и вне транзакции, и внутри неё.
 */
export async function partitionBounds(c: { query: Pool["query"] }): Promise<PartitionBound[]> {
  const { rows } = await c.query<PartitionBound>(
    `SELECT c.relname AS name, ${UPPER_EXPR} AS upper
       FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = 'track' AND p.relname = 'point'`,
  );
  return rows;
}

/**
 * Сколько суток осталось до того, как кончатся созданные партиции.
 * Меньше 3 — алерт: задача создания партиций отказала, и у приёма кончается взлётная полоса.
 *
 * ⚠️ Ответ — ТРИ состояния, а не два: сколько суток, «партиций нет вовсе» (ноль) и «запас
 * НЕ ПРОЧИТАН» (null). «Не знаю» и «ноль» — разные вещи, и человек должен видеть разницу:
 * ноль означает «принимать точки некуда», а «не прочитан» — «система не смогла посчитать».
 *
 * ⚠️ Граница партиции — это момент начала календарных суток, и разбирает его общий примитив
 * (`utcDayStartOf`, `lib/day.ts`): одна форма правила на обоих потребителя — на «запас» и на
 * «пора ли удалять» (`partitionAged`).
 *
 * ⚠️ Что было. Граница разбиралась тут СВОИМ разбором — `new Date(last + "T00:00:00Z")` — и
 * без всякой проверки. Граница, которую регулярка разобрала не в ISO, давала Invalid Date,
 * то есть `NaN`: при `DateStyle = 'Postgres, MDY'` PostgreSQL пишет ту же границу как
 * `12-14-2026` (проверено на живом PostgreSQL 17.11). А `NaN` в сравнении всегда ложь —
 * значит тревога «запас партиций на исходе», единственное, что предупреждает об остановке
 * приёма точек, МОЛЧА ГАСЛА, а в журнал уходило «запас партиций NaN суток».
 *
 * Теперь граница, которую прочитать не удалось, означает «запас неизвестен» (null): тревога
 * срабатывает, а сообщение говорит правду.
 *
 * ⚠️ Принимает и пул, и отдельное соединение — тем же приёмом, что и `partitionBounds`:
 * границы читаются в написании ТЕКУЩЕЙ сессии, и чтобы проверить, как ведёт себя не-ISO
 * `DateStyle`, нужен именно тот клиент, у которого он выставлен.
 */
export async function partitionRunwayDays(
  pool: { query: Pool["query"] },
  now: Date,
): Promise<number | null> {
  const bounds = await partitionBounds(pool);
  // Партиций нет вовсе — запас ноль, и это правда: принимать точки некуда.
  if (bounds.length === 0) return 0;
  const starts: Date[] = [];
  for (const b of bounds) {
    const s = b.upper === null ? null : utcDayStartOf(b.upper);
    // Хотя бы одна граница не прочитана — запас неизвестен целиком: иначе решение принималось
    // бы по неполным данным, и молча.
    if (s === null) return null;
    starts.push(s);
  }
  let last = -Infinity;
  for (const s of starts) last = Math.max(last, s.getTime());
  // ⚠️ «Сколько суток осталось» — у владельца границы (`daysSince`, `lib/retention-cut.ts`).
  // `last` здесь — миллисекунды (границу партиции даёт примитив `utcDayStartOf`), и путь этот
  // достижим только с конечным `last`: пустые границы и непрочитанные отсекаются выше.
  return daysSince(now, new Date(last));
}

/**
 * Автозакрытие. Две ветки, а не одна: предикат `last_point_at < now() - 6h` при
 * `last_point_at IS NULL` ложен всегда, и поездка, не приславшая ни одной точки, осталась бы
 * открытой навсегда — то есть хранилищем без срока, что запрещено M0.A §3.6.
 */
export async function closeAbandoned(pool: Pool, now: Date): Promise<{ abandoned: number; voided: number }> {
  const c = await pool.connect();
  try {
    const cutoff = hoursBefore(now, ABANDON_HOURS);
    const ab = await c.query(
      `UPDATE track.trip SET state = 2, ended_at = last_point_at, finish_reason = 'abandoned'
        WHERE state = 0 AND last_point_at IS NOT NULL AND last_point_at < $1
        RETURNING id`,
      [cutoff],
    );
    // Поездка, не приславшая НИ ОДНОЙ точки, не переводится в состояние, а УДАЛЯЕТСЯ.
    // Данных в ней нет, сворачивать нечего, гасить по сроку холодного слоя тоже нечего —
    // оставленная строка стала бы хранилищем без срока, а M0.A §3.6 требует срок для
    // каждого хранилища, которое документ создаёт. Проверка это и поймала.
    const vo = await deleteOlderThan<{ id: number }>(
      c,
      {
        table: "track.trip",
        olderThan: "started_at",
        where: "state = 0 AND last_point_at IS NULL",
        returning: "id",
      },
      cutoff,
    );
    for (const r of ab.rows) {
      await c.query(
        `INSERT INTO track.erasure_log (action, basis, target, detail)
         VALUES ('close_abandoned', 'retention_30d', $1, $2)`,
        [String(r.id), JSON.stringify({ hours: ABANDON_HOURS })],
      );
    }
    for (const r of vo.rows) {
      await c.query(
        `INSERT INTO track.erasure_log (action, basis, target, detail)
         VALUES ('delete_empty_trip', 'retention_30d', $1, $2)`,
        [String(r.id), JSON.stringify({ hours: ABANDON_HOURS, reason: "ни одной точки" })],
      );
    }
    await logRun(c, "close_abandoned", true, { abandoned: ab.rowCount ?? 0, voided: vo.count });
    return { abandoned: ab.rowCount ?? 0, voided: vo.count };
  } finally {
    c.release();
  }
}

/** Douglas–Peucker по координатам в E7. Возвращает индексы оставленных вершин. */
function douglasPeucker(pts: TrackPoint[], epsE7: number): number[] {
  if (pts.length <= 2) return pts.map((_, i) => i);
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const ax = pts[a].lngE7, ay = pts[a].latE7, bx = pts[b].lngE7, by = pts[b].latE7;
    const dx = bx - ax, dy = by - ay;
    const den = Math.hypot(dx, dy);
    let best = -1, bestD = -1;
    for (let i = a + 1; i < b; i++) {
      const d = den === 0
        ? Math.hypot(pts[i].lngE7 - ax, pts[i].latE7 - ay)
        : Math.abs(dy * (pts[i].lngE7 - ax) - dx * (pts[i].latE7 - ay)) / den;
      if (d > bestD) { bestD = d; best = i; }
    }
    if (bestD > epsE7) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  // Никогда не прореживаются (M0.A §2.4): границы сегментов и точки остановок.
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].flags & 0b0000_1110) keep[i] = 1;
  }
  const out: number[] = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(i);
  return out;
}

/** Упаковка свёрнутой трассы: старт абсолютом, дальше зигзаг-варинт по дельтам. */
function packTrack(pts: TrackPoint[]): Buffer {
  const out: number[] = [];
  const head = Buffer.alloc(12);
  head.writeInt32LE(pts[0].latE7, 0);
  head.writeInt32LE(pts[0].lngE7, 4);
  head.writeInt32LE(pts[0].tMs, 8);
  out.push(...head);
  const put = (n: number) => {
    let v = ((n << 1) ^ (n >> 31)) >>> 0;
    while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(v);
  };
  for (let i = 1; i < pts.length; i++) {
    put(pts[i].latE7 - pts[i - 1].latE7);
    put(pts[i].lngE7 - pts[i - 1].lngE7);
    put(pts[i].tMs - pts[i - 1].tMs);
    put(pts[i].accDm - pts[i - 1].accDm);
    put(pts[i].stopS - pts[i - 1].stopS);
    out.push(pts[i].flags);
  }
  return Buffer.from(out);
}

/** Итог свёртки: сколько поездок свёрнуто, сколько не вышло и сколько точек не читается. */
export type FoldResult = {
  /** Свёрнуто поездок. */
  folded: number;
  /** Поездок, которые не удалось свернуть — о них в журнале прогонов и в журнале службы. */
  failed: number;
  /** Точек, которые не расшифровались: пропущены, а не сорвали свёртку. */
  damaged: number;
};

/**
 * Свёртка на T+48 ч: расшифровать сырьё, прорядить, упаковать, зашифровать обратно.
 * Сырьё при этом НЕ удаляется — оно уходит вместе с партицией по возрасту (M0.A §3.1).
 *
 * Читает точки с явным `day` из строки поездки: в PostgreSQL 17 нет index skip scan, и
 * запрос без `day` дал бы Seq Scan по каждой партиции.
 *
 * ⚠️ Поездка свёртывается ПО ОДНОЙ, и ошибка одной не отменяет остальные. Прежде точки
 * расшифровывались одним `map` без защиты, и одна повреждённая точка бросала исключение
 * из всего прогона. Свёртка стоит в начале регламента, а падение на ней отменяло удаление
 * сырья по возрасту, погашение свёрнутых трасс и ВСЕ прочие чистки (чат, вызовы, рейтинги,
 * карма, комментарии, аккаунты): одна битая строка в одной таблице выключала обещание
 * срока хранения целиком. Теперь такая поездка пропускается, её отказ пишется в журнал
 * прогонов, а остальные сворачиваются.
 *
 * ⚠️ Изоляция — ОБЩЕЕ правило (`isolateQueue`, `lib/queue-isolation.ts`), а не своя копия
 * здесь: «отказ одного элемента — не отказ очереди» работает на всех уровнях регламента
 * (процедура, поездка, аккаунт), и правило одно — у владельца.
 *
 * Повреждённые ТОЧКИ внутри поездки пропускаются — правило одно на все чтения точек
 * (`lib/track-points.ts`).
 */
export async function foldDueTrips(pool: Pool, now: Date, limit = 50): Promise<FoldResult> {
  const c = await pool.connect();
  let folded = 0;
  let failed = 0;
  let damaged = 0;
  let skipped = 0;
  try {
    const due = await c.query(
      `SELECT id, day, started_at, trip_key_wrapped, key_epoch
         FROM track.trip
        WHERE rolled_at IS NULL AND state IN (1, 2) AND ended_at < $1
        ORDER BY ended_at LIMIT $2`,
      [hoursBefore(now, FOLD_DELAY_HOURS), limit],
    );

    // ⚠️ Поездки свёртываются ПО ОДНОЙ, и отказ одной не отменяет остальные: изоляция —
    // общее правило (`isolateQueue`, `lib/queue-isolation.ts`), то же, что у шагов регламента
    // и у аккаунтов ретеншна.
    await isolateQueue(
      due.rows.map((t) => ({
        name: String(t.id),
        run: async () => {
          try {
            // Транзакция на поездку: замок уровня транзакции умирает вместе с ней, а проверка
            // и свёртка идут под одним и тем же замком.
            await c.query("BEGIN");
            await takeAdvisoryLockById(c, TRIP_LOCK_CLASS, t.id);

            // ⚠️ Перепроверка ПОД замком. Список поездок прочитан БЕЗ замка, и между чтением
            // и нашим захватом поездку могла свернуть другой прогон: два одновременных
            // прогона регламента выбирали одну и ту же поездку, оба её сворачивали, и в
            // журнал уничтожения падало по две строки на одну поездку, а счётчик `folded`
            // показывал две свёртки вместо одной. Теперь второй, дождавшись замка, видит
            // `rolled_at` и пропускает поездку: свёртка одна, и запись в журнал одна.
            const { rows: [fresh] } = await c.query<{ rolled_at: Date | null }>(
              `SELECT rolled_at FROM track.trip WHERE id = $1`,
              [t.id],
            );
            if (!fresh || fresh.rolled_at) {
              skipped += 1;
              await c.query("COMMIT");
              return;
            }

            const read = await readTripPoints(c, {
              id: t.id,
              day: t.day,
              started_at: t.started_at,
              trip_key_wrapped: t.trip_key_wrapped,
              key_epoch: t.key_epoch,
            });
            damaged += read.damaged;
            const pts = read.points;
            const startedMs = new Date(t.started_at).getTime();

            // Число оставленных вершин — из того же прореживания, а не из второго прогона
            // того же алгоритма: повторный Douglas–Peucker по всей трассе стоил второго
            // полного прохода, а результат был тот же — функция чистая.
            let vertices = 0;
            if (pts.length === 0) {
              // Свернуть нечего, но и висеть вечно нельзя: помечаем свёрнутой пустой.
              await c.query(`UPDATE track.trip SET rolled_at = now(), folded_vertices = 0 WHERE id = $1`, [t.id]);
            } else {
              const keepIdx = douglasPeucker(pts, DP_EPS_E7);
              const kept = keepIdx.map((i) => pts[i]);
              vertices = kept.length;
              const blob = sealTripField(read.key, "folded", t.id, startedMs, packTrack(kept));
              await c.query(
                `UPDATE track.trip SET folded_track = $2, folded_vertices = $3, rolled_at = now() WHERE id = $1`,
                [t.id, blob, vertices],
              );
            }
            await c.query(
              `INSERT INTO track.erasure_log (action, basis, target, rows_est, detail)
               VALUES ('fold', 'retention_30d', $1, $2, $3)`,
              [String(t.id), pts.length, JSON.stringify({ vertices, damaged: read.damaged })],
            );
            await c.query("COMMIT");
            folded++;
          } catch (e) {
            // Отказ одной поездки — не отказ всего прогона. Откат — здесь же, а запись в
            // журнал прогонов — по цепочке изоляции (сразу после отказа, до следующей
            // поездки: журнал отказов и есть доказательство исполнения срока).
            await c.query("ROLLBACK").catch(() => {});
            throw e;
          }
        },
      })),
      async (name, error) => {
        failed++;
        await logRun(c, "fold", false, { trip: Number(name), error }).catch(() => {});
      },
    );
    await logRun(c, "fold", true, { folded, due: due.rowCount, failed, damaged, skipped });
    return { folded, failed, damaged };
  } finally {
    c.release();
  }
}

/**
 * Пора ли партиции уходить по возрасту.
 *
 * ⚠️ Граница партиции читается регуляркой из `pg_get_expr`, и на границе, которую регулярка
 * не разобрала, она возвращает NULL. Прежде код считал `new Date("nullT00:00:00Z")` — это
 * Invalid Date, а сравнение Invalid Date с чем угодно даёт false, то есть «не пора».
 * Удаление при этом ПРОДОЛЖАЛОСЬ: условие «верхняя граница позже отсечки» было ложным,
 * значит партиция считалась старой и уходила в DROP вместе с сырьём, которое ещё не
 * отслужило срок.
 *
 * Теперь такая партиция пропускается: срок не вычислился — значит удалять нельзя. Правило
 * строгое: удалять можно только то, про что известно, что оно старое.
 *
 * ⚠️ Граница разбирается общим примитивом (`utcDayStartOf`, `lib/day.ts`) — тем же, что и
 * «запас партиций» (`partitionRunwayDays`). Прежде разбор был СВОИМ, и в двух местах он
 * различался: здесь непрочитанная граница давала «не пора», а там — `NaN`, и тревога
 * «запас партиций на исходе» от этого `NaN` молча гасла.
 */
export function partitionAged(upper: string | null, cutoff: Date): boolean {
  const at = upper === null ? null : utcDayStartOf(upper);
  if (!at) return false;
  return at.getTime() <= cutoff.getTime();
}

/**
 * Удаление сырья: DROP партиции по возрасту.
 *
 * Инвариант, без которого ретеншн уносит именно то, ради чего продукт существует: партиция
 * не удаляется, пока в ней есть точки поездки с `rolled_at IS NULL`. Оборванная поездка
 * пропавшего человека закрывается автозакрытием и сворачивается на общих основаниях
 * (M0.A §3.1) — но если свёртка почему-то не прошла, сырьё обязано дождаться её, а не
 * исчезнуть по расписанию.
 *
 * Три шага, а не один: `DETACH ... CONCURRENTLY` нельзя выполнять внутри транзакционного
 * блока (проверено), поэтому журнал пишется отдельно, затем отцепление, затем DROP.
 */
export async function dropAgedPartitions(pool: Pool, now: Date): Promise<string[]> {
  const cutoff = daysBefore(now, RAW_RETENTION_DAYS);
  const dropped: string[] = [];
  const c = await pool.connect();
  try {
    // Каталог и границы — из общего места (`partitionBounds`), а не из своей копии запроса.
    const parts = await partitionBounds(c);

    for (const p of parts) {
      // Партиция удаляется, когда САМАЯ НОВАЯ строка в ней старше срока — то есть когда
      // верхняя граница диапазона уже за горизонтом. Иначе удалили бы точки, которым ещё
      // нет месяца (M0.A §3.4).
      //
      // Граница, которую не удалось прочитать, — это тоже «не пора»: срок не вычислился,
      // значит удалять нельзя (см. `partitionAged`).
      if (!partitionAged(p.upper, cutoff)) {
        // Молча пропустить нельзя: молчание выглядело бы как «партиций нет, удалять нечего».
        // ⚠️ Пишем и когда границу не прочитал разбор границы (NULL), и когда прочитал, но не
        // как каноническую дату (`12-14-2026` при `DateStyle = 'Postgres, MDY'`): раньше во
        // втором случае молчание было полным — граница в базе есть, срок не вычислился, и
        // сырьё, которому пора уходить, ждало следующего прогона. Теперь причина в журнале.
        if (p.upper === null || utcDayStartOf(p.upper) === null) {
          await logRun(c, "drop_partition", false, {
            skipped: p.name,
            reason: "верхняя граница партиции не прочитана — срок не вычислился",
            upper: p.upper,
          });
        }
        continue;
      }

      const guard = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM track.${p.name} pt
           JOIN track.trip t ON t.id = pt.trip_id
          WHERE t.rolled_at IS NULL`,
      );
      if (Number(guard.rows[0].n) > 0) {
        await logRun(c, "drop_partition", false, {
          skipped: p.name,
          reason: "есть точки несвёрнутых поездок",
          rows: Number(guard.rows[0].n),
        });
        continue;
      }

      const est = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM track.${p.name}`);
      await c.query(
        `INSERT INTO track.erasure_log (action, basis, target, rows_est, detail)
         VALUES ('drop_partition', 'retention_30d', $1, $2, $3)`,
        [p.name, Number(est.rows[0].n), JSON.stringify({ upper: p.upper, cutoff: utcDay(cutoff) })],
      );
      await c.query(`ALTER TABLE track.point DETACH PARTITION track.${p.name} CONCURRENTLY`);
      await c.query(`DROP TABLE track.${p.name}`);
      dropped.push(p.name);
    }
    await logRun(c, "drop_partition", true, { dropped });
    return dropped;
  } finally {
    c.release();
  }
}

/** Холодный слой: 6 месяцев от конца поездки (решение владельца, M0.A §8.3). */
export async function pruneFolded(pool: Pool, now: Date): Promise<number> {
  const c = await pool.connect();
  try {
    const cutoff = daysBefore(now, FOLDED_RETENTION_DAYS);
    // ⚠️ Холодный слой узнаётся по `rolled_at` — той же отметке, которую ставит свёртка, —
    // а НЕ по наличию свёрнутой трассы.
    //
    // Прежде стояло `folded_track IS NOT NULL`, то есть «у поездки есть свёрнутая трасса».
    // Поездка, которой нечего сворачивать, сворачивается ПУСТОЙ: отметка `rolled_at`
    // поставлена, `folded_vertices = 0`, а `folded_track` — NULL. Такая поездка для
    // `pruneFolded` была невидимой, и её ключ поездки (`trip_key_wrapped`) оставался в базе
    // НАВСЕГДА: обещание «холодный слой живёт 6 месяцев» для неё не исполнялось никогда.
    //
    // Достижимо это не только на «пустой» поездке (человек закрыл запись, не отправив ни
    // одной точки): так же сворачивается поездка, у которой ВСЕ точки оказались повреждены, —
    // а такая поездка тем более не должна держать ключ вечно.
    //
    // Второе условие — «ещё что-то стирать» — оставляет прогон идемпотентным: стёртый ключ
    // и пустая трасса больше не попадают под обновление, а значит повторный прогон не пишет
    // вторую строку в журнал уничтожения.
    const r = await c.query(
      `UPDATE track.trip SET folded_track = NULL, ends_enc = NULL, dest_enc = NULL,
                             trip_key_wrapped = '\\x'::bytea
        WHERE ended_at < $1 AND rolled_at IS NOT NULL
          AND (folded_track IS NOT NULL OR octet_length(trip_key_wrapped) > 0)
        RETURNING id`,
      [cutoff],
    );
    for (const row of r.rows) {
      await c.query(
        `INSERT INTO track.erasure_log (action, basis, target, detail)
         VALUES ('prune_folded', 'retention_6m', $1, $2)`,
        [String(row.id), JSON.stringify({ cutoff: utcDay(cutoff) })],
      );
    }
    await logRun(c, "prune_folded", true, { pruned: r.rowCount });
    return r.rowCount ?? 0;
  } finally {
    c.release();
  }
}

/**
 * Прогон шагов по одному: отказ одного шага — не отказ остальных.
 *
 * ⚠️ Зачем это отдельное правило, а не «просто try/catch в каждом шаге».
 *
 * Правило проекта гласит: «отказ одной процедуры — не отказ всего прогона». Оно было
 * применено на один уровень ниже (в `foldDueTrips`: отказ одной поездки не отменяет
 * свёртку остальных), а на уровне самих ПРОЦЕДУР и второй половины тика — нет. Там стоял
 * один общий `try/catch` вокруг всего прогона, и последствия были ровно те же, что
 * описаны в шапке `foldDueTrips`: «одна битая строка в одной таблице выключала обещание
 * срока хранения целиком» — удаление сырья, погашение свёрнутых трасс, чат, вызовы,
 * заявки, рейтинги, краудсигналы, карма, комментарии и аккаунты.
 *
 * Порядок шагов сохраняется: он и дальше значим (свёртка — до удаления сырья).
 * Изменилось только одно — упавший шаг больше не отменяет следующие.
 *
 * Отказ не глотается: он попадает в `failed` и пишется в журнал громко. Молчаливый
 * прогон без части шагов — это ровно тот «тихий отказ», который проект уже называл
 * недопустимым.
 *
 * ⚠️ Изоляция — ОБЩЕЕ правило (`isolateQueue`, `lib/queue-isolation.ts`), а не своя копия
 * здесь. Правило «отказ одного элемента очереди — не отказ очереди» одно на все уровни
 * регламента (процедура — здесь, поездка — `foldDueTrips`, аккаунт —
 * `pruneVisitorAccounts`), и оно живёт у владельца. Здесь осталось только СЛОВА регламента:
 * как называется упавший шаг в журнале.
 */
export async function runSteps(
  steps: QueueItem[],
  log: (message: string) => void = () => {},
): Promise<QueueResult> {
  return isolateQueue(steps, (name, error) => {
    log(`регламент трасс: шаг «${name}» НЕ ОТРАБОТАЛ: ${error}`);
  });
}

/**
 * Полный прогон регламента. Порядок значим: свёртка до удаления сырья.
 *
 * ⚠️ Шаги изолированы: отказ одного не отменяет остальные (см. `runSteps`). Поведение
 * успешного прогона прежнее — те же процедуры, тот же порядок, те же числа.
 */
export async function runMaintenance(
  pool: Pool,
  now = new Date(),
  log: (message: string) => void = () => {},
) {
  let partitions: string[] = [];
  let closed = { abandoned: 0, voided: 0 };
  let fold: FoldResult = { folded: 0, failed: 0, damaged: 0 };
  let dropped: string[] = [];
  let pruned = 0;
  // null — запас партиций НЕ ПРОЧИТАН (граница не разобралась). Это не ноль: ноль — это
  // «партиций нет вовсе», а «не прочитан» — «не смогли посчитать». Разные вещи, и тревога
  // по ним разная.
  let runway: number | null = null;

  const outcome = await runSteps(
    [
      {
        name: "партиции вперёд",
        run: async () => {
          partitions = await ensurePartitions(pool, now);
        },
      },
      {
        name: "автозакрытие поездок",
        run: async () => {
          closed = await closeAbandoned(pool, now);
        },
      },
      {
        name: "свёртка поездок",
        run: async () => {
          fold = await foldDueTrips(pool, now);
        },
      },
      {
        name: "удаление сырья по возрасту",
        run: async () => {
          dropped = await dropAgedPartitions(pool, now);
        },
      },
      {
        name: "холодный слой",
        run: async () => {
          pruned = await pruneFolded(pool, now);
        },
      },
      {
        name: "запас партиций",
        run: async () => {
          runway = await partitionRunwayDays(pool, now);
        },
      },
    ],
    log,
  );

  return {
    partitions: partitions.length,
    ...closed,
    folded: fold.folded,
    /** Поездок, которые не свернулись: их сырьё ждёт следующего прогона. */
    foldFailed: fold.failed,
    /** Пропущенных при расшифровке точек — поездка свёрнута, но трасса неполна. */
    foldDamaged: fold.damaged,
    dropped,
    pruned,
    /** Суток до конца партиций; null — запас НЕ ПРОЧИТАН (граница не разобралась). */
    runway,
    epoch: currentEpoch(),
    /** Шаги, которые не отработали: на здоровом прогоне — пусто. */
    failed: outcome.failed,
  };
}
