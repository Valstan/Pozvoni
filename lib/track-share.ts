// Ссылка доступа доверенному контакту и «мёртвая рука» — спринт 4 (M0.A §5, §6.3–6.4).
//
// Решения владельца 2026-09-02:
//  - §8.6: пороги подбираем сами; бюджета ложных тревог НЕТ — лучше лишняя тревога, чем
//    пропущенная («пастух и волк» наоборот: контакт, которого зря дёрнули, переживёт;
//    человек, которого не искали, — нет).
//  - §8.8: канал уведомления — ссылка в этом же приложении: знакомый открывает её и видит
//    трекер. Ни push, ни SMS. Вошедший в ПОЗВОНИ знакомый видит поездку и в списке
//    «поездки знакомых» без ссылки.
//  - §8.2: родитель видит поездку ребёнка — та же ссылка, сценарий разрешён и назван в
//    интерфейсе.
//
// Формат ссылки — `/t/<lookup>#<verifier>` (§6.3): lookup в пути, verifier во фрагменте.
// Фрагмент не уходит на сервер по протоколу — ни в логи, ни в Referer; страница-оболочка
// читает location.hash и шлёт verifier телом POST. В базе — SHA-256 verifier'а, не он сам.
// Токен не одноразовый: превью-бот мессенджера открыл бы ссылку первым и сжёг её.

import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { trackPool } from "./track-db.ts";
import { secretHash } from "./track-crypto.ts";
import { MAX_LABEL } from "./track-limits.ts";
import { readTripPoints } from "./track-points.ts";
import { authorizeTrip, authorizeWrite } from "./track-trips.ts";
import { judgeShareAccess } from "./track-access.ts";
import { listMessages, readContactPhone, type ChatMessage } from "./track-chat.ts";
import { readAllRows } from "./sql-read.ts";
import { textOf } from "./request-input.ts";

// --- пороги «мёртвой руки» ---------------------------------------------------------
//
// Два состояния с разными порогами (M0.A §5.3): «поездка идёт, данных нет» и «поездка
// закончена, подтверждения нет». Клиентская лестница (TripRecorder) спрашивает человека
// через 10 мин неподвижности и трижды с шагом 5 мин, затем завершает поездку с причиной
// `idle` — то есть к 25–30-й минуте молчания сам клиент уже сказал «не отвечает».
// Серверная лестница ниже — страховка на случай, когда клиента уже нет (телефон разбит,
// разряжен, отобран): ей нечего спросить, она считает время.
export const ALARM = {
  /** Поездка идёт, точек нет столько минут → тревога (контакт видит «данные не поступают»). */
  silenceMin: 20,
  /** Окно отмены после тревоги: пассажир успевает нажать «всё в порядке». Затем раскрытие. */
  cancelWindowMin: 10,
} as const;

const b64 = (b: Buffer) => b.toString("base64url");

/**
 * Каноничная запись ссылки — по РАЗБИТЫМ байтам.
 *
 * ⚠️ Зачем она отдельная. base64url неоднозначен: 22 символа кодируют 16 байт, то есть
 * последние 4 бита последнего символа НЕ используются, и разбор их молча игнорирует. Поэтому
 * у одной ссылки ШЕСТНАДЦАТЬ записей: все шестнадцать разбирались в один и тот же буфер, и
 * ссылка, выданная человеку, открывалась шестнадцатью разными адресами.
 *
 * Чем это было плохо. Потолок на ссылку («30 просмотров в минуту на ссылку», «20 сообщений
 * в минуту») считался по СТРОКЕ из адреса, а поездка опознавалась по РАЗБИТЫМ байтам. Шестнадцать
 * записей одной ссылки давали шестнадцать отдельных счётчиков, и потолок, обещанный на
 * ссылку, держался в шестнадцать раз слабее обещанного. Ровно тот класс, что закрыт для
 * карточного потолка (промт КАРМАНА #888): ресурс защищают по ресурсу, а не по тому, как он
 * написан в адресе.
 */
function lookupKey(lookup: Buffer): string {
  return lookup.toString("base64url");
}

/**
 * Разбор lookup из пути: 16 байт base64url в КАНОНИЧНОЙ записи, иначе null.
 *
 * ⚠️ Каноничной — потому что запись ссылки это токен, а у токена одна запись. Пока разбор
 * принимал любую из шестнадцати, у одной ссылки было шестнадцать адресов (см. `lookupKey`).
 * Мы выдаём только каноничные (`createShare` и «поездки знакомых» кодируют байты сами), и
 * ни одну из остальных мы никогда не выдавали.
 */
export function parseLookup(raw: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{22}$/.test(raw)) return null;
  const b = Buffer.from(raw, "base64url");
  if (b.length !== 16) return null;
  return lookupKey(b) === raw ? b : null;
}

/**
 * Ключ потолка на ссылку — по РАЗБИТЫМ байтам ссылки, а не по строке из адреса.
 *
 * ⚠️ Правило одно, и оно в одном месте. Потолок на ссылку обещан на ССЫЛКУ («окно — на
 * ссылку, не на клиента»), а ссылка — это буфер байтов, а не её запись в адресе. Пока ключ
 * строился из строки (`view:${raw}`), у одной ссылки было шестнадцать счётчиков вместо
 * одного, и потолок можно было обойти, не тронув его ни разу.
 *
 * `prefix` — имя правила («view», «chat»): это РАЗНЫЕ правила с разными числами и разными
 * окнами, и смешивать их нельзя. Общее у них одно — ресурс, и общее место — здесь.
 */
export function shareLimitKey(prefix: string, lookup: Buffer): string {
  return `${prefix}:${lookupKey(lookup)}`;
}

/**
 * Ключ ссылки из фрагмента адреса: base64url, 20–64 символа, иначе null.
 *
 * Единственный экземпляр правила. Оно было написано дважды — в роуте просмотра поездки и
 * в роуте переписки, — и обе копии обязаны говорить одно и то же: ключ ссылки это секрет,
 * и «похожий на ключ» для прав доступа и для переписки должно означать одно и то же.
 * Разойдутся — поездка откроется, а чат в ней нет (или наоборот).
 *
 * null — вместо мусора: негодный ключ равносилен отсутствующему, а не «почти верному».
 */
export function parseVerifier(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return /^[A-Za-z0-9_-]{20,64}$/.test(raw) ? raw : null;
}

export type ShareInfo = {
  id: number;
  label: string | null;
  path: string | null;
  createdAt: string;
  revokedAt: string | null;
  viewCount: number;
  lastViewedAt: string | null;
  /**
   * Привязана ли ссылка к вошедшему зрителю — тогда у него она есть в «поездках знакомых».
   * ⚠️ Здесь это «к кому-то» (взгляд пассажира на свои ссылки), а в `ShareView` — «к тебе
   * самому» (взгляд зрителя на открытую ссылку). Правило одно: список «поездки знакомых»
   * отбирается по `viewer_user_id = вошедший`.
   */
  boundToViewer: boolean;
};

/**
 * Выдать ссылку. Подпись («маме», «Ивану») — слово пассажира для себя, чтобы различать
 * ссылки и отзывать нужную; о контакте мы ничего не храним (M0.A §7.5).
 */
export async function createShare(
  tripId: number,
  writeToken: string,
  label: string | null,
): Promise<{ ok: true; share: ShareInfo } | { ok: false }> {
  if (!(await authorizeWrite(tripId, writeToken))) return { ok: false };
  const lookup = randomBytes(16);
  const verifier = b64(randomBytes(32));
  const clean = textOf(label, MAX_LABEL) || null;
  const { rows: [r] } = await trackPool().query<{ id: number; created_at: Date }>(
    `INSERT INTO track.share (trip_id, lookup_id, verifier_hash, label)
     VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
    [tripId, lookup, secretHash(verifier), clean],
  );
  return {
    ok: true,
    share: {
      id: r.id,
      label: clean,
      // Путь с фрагментом отдаётся ровно один раз — здесь. Дальше его знает только пассажир.
      path: `/t/${b64(lookup)}#${verifier}`,
      createdAt: r.created_at.toISOString(),
      revokedAt: null,
      viewCount: 0,
      lastViewedAt: null,
      boundToViewer: false,
    },
  };
}

/**
 * Ссылки поездки и признак живого показа — ОДНА выборка строки поездки.
 *
 * ⚠️ Раньше роут спрашивал `live_share` отдельным запросом: строка поездки читалась
 * дважды (здесь — на проверке права, и ещё раз — на свойстве), и второе чтение было
 * вторым экземпляром одного и того же. Теперь право и свойство приходят из одной
 * проверки (`authorizeTrip`), а список ссылок — из одного запроса.
 */
export async function listShares(
  tripId: number,
  writeToken: string,
): Promise<{ shares: ShareInfo[]; live: boolean } | null> {
  const t = await authorizeTrip(tripId, writeToken);
  if (!t) return null;
  const { rows } = await trackPool().query<{
    id: number; label: string | null; created_at: Date; revoked_at: Date | null;
    view_count: number; last_viewed_at: Date | null; viewer_user_id: number | null;
  }>(
    `SELECT id, label, created_at, revoked_at, view_count, last_viewed_at, viewer_user_id
       FROM track.share WHERE trip_id = $1 ORDER BY id`,
    [tripId],
  );
  return {
    live: t.live_share,
    shares: rows.map((r) => ({
      id: r.id,
      label: r.label,
      path: null,
      createdAt: r.created_at.toISOString(),
      revokedAt: r.revoked_at?.toISOString() ?? null,
      viewCount: r.view_count,
      lastViewedAt: r.last_viewed_at?.toISOString() ?? null,
      boundToViewer: r.viewer_user_id !== null,
    })),
  };
}

/**
 * Отозвать ссылку.
 *
 * ⚠️ Отзыв — это СОСТОЯНИЕ, а не разовое действие. Отозвать уже отозванное — не отказ:
 * желаемое состояние (ссылка отозвана) наступило, и говорить «не удалось отозвать» было бы
 * ложью о том, что сейчас с ссылкой.
 *
 * Чем это обернулось. Отзыв срабатывал условием `revoked_at IS NULL`, то есть РОВНО ОДИН
 * РАЗ: повторный вызов (двойное нажатие, потерянный ответ, вторая вкладка с той же поездкой)
 * получал 404 — и панель показывала «не удалось отозвать», хотя ссылка отозвана была. То
 * есть человек, который только что успешно отозвал ссылку, читал об отказе — и это ровно
 * тот класс лжи, который линза уже называла для «Сохранено» при пропавших ценах.
 *
 * Теперь отзыв идемпотентен: отозванная ссылка — успех, и повторный отзыв ничего не меняет.
 * Отказ остаётся только у действительно НЕСУЩЕСТВУЮЩЕЙ ссылки (её нет или она не по этой
 * поездке) — там 404 остаётся 404.
 */
export async function revokeShare(tripId: number, writeToken: string, shareId: number): Promise<boolean> {
  if (!(await authorizeWrite(tripId, writeToken))) return false;
  const r = await trackPool().query(
    `UPDATE track.share SET revoked_at = now() WHERE id = $1 AND trip_id = $2 AND revoked_at IS NULL`,
    [shareId, tripId],
  );
  if ((r.rowCount ?? 0) > 0) return true;
  // Уже отозвана — это не отказ, а целевое состояние. Отличаем его от «такой ссылки нет»:
  // отказ остаётся отказом, но «уже отозвана» — успех.
  const { rows } = await trackPool().query(
    `SELECT 1 FROM track.share WHERE id = $1 AND trip_id = $2 AND revoked_at IS NOT NULL`,
    [shareId, tripId],
  );
  return rows.length > 0;
}

/** Живой трек — явное, разовое, per-trip включение самим пассажиром (M0.A §5.2). */
export async function setLive(tripId: number, writeToken: string, live: boolean): Promise<boolean> {
  if (!(await authorizeWrite(tripId, writeToken))) return false;
  await trackPool().query(`UPDATE track.trip SET live_share = $2 WHERE id = $1`, [tripId, live]);
  return true;
}

/** «Всё в порядке» от пассажира: гасит тревогу, если раскрытия ещё не было. */
export async function allOk(tripId: number, writeToken: string, now = new Date()): Promise<boolean> {
  if (!(await authorizeWrite(tripId, writeToken))) return false;
  await trackPool().query(
    `UPDATE track.trip
        SET all_ok_at = $2,
            alarm_at = CASE WHEN disclosed_at IS NULL THEN NULL ELSE alarm_at END
      WHERE id = $1`,
    [tripId, now],
  );
  return true;
}

// --- серверная лестница -------------------------------------------------------------

/**
 * Один шаг лестницы для всех открытых поездок. Идемпотентен, вызывается раз в минуту.
 *
 * 1. Поездка идёт, последняя точка (или старт) старше `silenceMin` → `alarm_at`.
 * 2. Точки снова пошли после тревоги и раскрытия ещё не было → тревога снимается.
 * 3. Тревога старше `cancelWindowMin`, «всё в порядке» после неё не было → раскрытие.
 * 4. Поездка закрыта клиентом как `idle` или сервером как `abandoned` → раскрытие сразу:
 *    человека уже спрашивали трижды, либо его нет шесть часов.
 * Раскрытие необратимо (§5.3): `disclosed_at` никогда не снимается.
 */
export async function escalateTrips(pool: Pool, now = new Date()): Promise<{
  alarmed: number; calmed: number; disclosed: number;
}> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const alarmed = await c.query(
      `UPDATE track.trip SET alarm_at = $1
        WHERE state = 0 AND alarm_at IS NULL AND disclosed_at IS NULL
          AND COALESCE(last_point_at, started_at) < $1::timestamptz - make_interval(mins => $2)
          AND (all_ok_at IS NULL OR all_ok_at < $1::timestamptz - make_interval(mins => $2))`,
      [now, ALARM.silenceMin],
    );
    const calmed = await c.query(
      `UPDATE track.trip SET alarm_at = NULL
        WHERE state = 0 AND alarm_at IS NOT NULL AND disclosed_at IS NULL
          AND last_point_at > alarm_at`,
      [],
    );
    const disclosed = await c.query(
      `UPDATE track.trip SET disclosed_at = $1
        WHERE disclosed_at IS NULL AND (
          (alarm_at IS NOT NULL AND alarm_at < $1::timestamptz - make_interval(mins => $2)
             AND (all_ok_at IS NULL OR all_ok_at < alarm_at))
          OR finish_reason IN ('idle', 'abandoned')
        )`,
      [now, ALARM.cancelWindowMin],
    );
    await c.query("COMMIT");
    return {
      alarmed: alarmed.rowCount ?? 0,
      calmed: calmed.rowCount ?? 0,
      disclosed: disclosed.rowCount ?? 0,
    };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// --- просмотр по ссылке --------------------------------------------------------------

export type TripStatus =
  | "recording"   // идёт, данные поступают
  | "silent"      // идёт, данных нет дольше порога (тревога)
  | "disclosed"   // трек раскрыт «мёртвой рукой»
  | "finished"    // завершена человеком
  | "abandoned";  // закрыта сервером после 6 ч молчания

export type ViewPoint = { lat: number; lng: number; tMs: number; flags: number };

export type ShareView = {
  label: string | null;
  status: TripStatus;
  startedAt: string;
  endedAt: string | null;
  finishReason: string | null;
  lastPointAt: string | null;
  lastPointAgeS: number | null;
  pointCount: number;
  alarmAt: string | null;
  disclosedAt: string | null;
  allOkAt: string | null;
  /** Трек показан: либо раскрыт, либо пассажир включил живой показ. */
  trackVisible: boolean;
  live: boolean;
  /** Точки — только если trackVisible; иначе пусто. */
  track: ViewPoint[];
  /** Сырьё удалено по сроку, трасса недоступна (§3.1). */
  trackExpired: boolean;
  /**
   * Ссылка привязана к ВАМ — к этой сессии. Тогда она есть и в вашем списке «поездки
   * знакомых», и обещание на экране правдиво.
   *
   * ⚠️ Не «привязана к кому-то». Список «поездки знакомых» отбирается по
   * `viewer_user_id = этот вошедший`, и привязка к другому человеку в списке знакомых
   * поездки не даёт. Раньше здесь стояло «привязана к кому угодно» — и второй зритель с
   * тем же ключом видел «эта поездка есть и в вашем списке», хотя её там не было.
   */
  boundToViewer: boolean;
  /** Переписка (спринт 6); после свёртки пусто. */
  messages: ChatMessage[];
  /** Номер для связи, если пассажир оставил; иначе null. */
  contactPhone: string | null;
  /** Переписка закрыта (поездка свёрнута). */
  chatClosed: boolean;
};

export type ResolveResult =
  | { ok: true; view: ShareView }
  | { ok: false; reason: "not_found" | "revoked" | "forbidden" };

type ShareRow = {
  share_id: number; label: string | null; verifier_hash: Buffer; revoked_at: Date | null;
  viewer_user_id: number | null;
  trip_id: number; day: string; started_at: Date; ended_at: Date | null; state: number;
  finish_reason: string | null; last_point_at: Date | null; point_count: number;
  trip_key_wrapped: Buffer; key_epoch: number; alarm_at: Date | null; disclosed_at: Date | null;
  all_ok_at: Date | null; live_share: boolean; rolled_at: Date | null;
};

/**
 * Статус поездки для человека — ОДНО правило на страницу ссылки и на список «поездки
 * знакомых» (`sharedWithUser`).
 *
 * ⚠️ Раньше это выражение было написано дважды, и разъезд был бы тихим: список знакомых
 * показал бы «поездка идёт», а страница ссылки — «тревога», и человек решал бы, кому
 * верить. Порядок веток значим: раскрытие важнее состояния, тревога важнее «идёт».
 */
export function tripStatus(t: {
  disclosed_at: Date | null;
  state: number;
  alarm_at: Date | null;
  finish_reason: string | null;
}): TripStatus {
  if (t.disclosed_at) return "disclosed";
  if (t.state === 0) return t.alarm_at ? "silent" : "recording";
  return t.finish_reason === "abandoned" ? "abandoned" : "finished";
}

/**
 * Открыть поездку по ссылке. Доступ даёт verifier из фрагмента ЛИБО сессия знакомого,
 * который уже открывал эту ссылку с verifier'ом (тогда она «его», §8.8: трекер в
 * приложении). Каждое ОТКРЫТИЕ считается — журнал просмотров показывается пассажиру
 * постфактум, push в момент просмотра не шлётся (§5.5).
 *
 * ⚠️ `poll` — страница перечитывает тот же открытый документ (чат, живой трек) и зовёт
 * сервер каждые 10 секунд. Опрос — не открытие: счётчик просмотров и времена просмотров
 * он не двигает. Без этой метки «открывали N раз» росло бы на шесть в минуту у одного
 * человека, и пассажиру показывалось бы то, чего не было. Старый клиент (без метки)
 * считается как раньше — правило по умолчанию «считать», а не «не считать».
 */
export async function resolveShare(
  lookup: Buffer,
  verifier: string | null,
  viewerUserId: number | null,
  now = new Date(),
  poll = false,
): Promise<ResolveResult> {
  const pool = trackPool();
  const { rows } = await pool.query<ShareRow>(
    `SELECT s.id AS share_id, s.label, s.verifier_hash, s.revoked_at, s.viewer_user_id,
            t.id AS trip_id, t.day::text AS day, t.started_at, t.ended_at, t.state,
            t.finish_reason, t.last_point_at, t.point_count, t.trip_key_wrapped, t.key_epoch,
            t.alarm_at, t.disclosed_at, t.all_ok_at, t.live_share, t.rolled_at
       FROM track.share s JOIN track.trip t ON t.id = s.trip_id
      WHERE s.lookup_id = $1`,
    [lookup],
  );
  const r = rows[0];
  if (!r) return { ok: false, reason: "not_found" };

  // Право — то же правило, что у чата (`lib/track-access.ts`): один экземпляр.
  const access = judgeShareAccess(r, verifier, viewerUserId);
  if (!access.ok) return { ok: false, reason: access.reason };
  const byVerifier = access.byVerifier;

  // Привязка к вошедшему знакомому — один раз, по первому открытию с verifier'ом.
  const bind = byVerifier && viewerUserId !== null && r.viewer_user_id === null;
  // ⚠️ ОПРОС НЕ ПРИВЯЗЫВАЕТ. Метка `poll` означает «страница перечитывает тот же открытый
  // документ», и она обязана значить одно и то же для ВСЕХ четырёх столбцов этого UPDATE:
  // счётчика открытий, времён просмотра и привязки к вошедшему.
  //
  // Что было. Привязка к вошедшему знакомому в списке «поездки знакомых» была единственным
  // столбцом, который метку `poll` игнорировал: три соседа её честно слушались, а привязка
  // — нет. То есть правило «привязка идёт по первому ОТКРЫТИЮ с ключом»
  // (`lib/track-access.ts`) могло сработать на опросе.
  //
  // Чем это обернулось. Клиент шлёт verifier в каждом запросе (`components/TripView.tsx`),
  // и опросом он становится после первого успешного ответа. Войти в «ПОЗВОНИ» можно и
  // ПОСЛЕ открытия ссылки (например, в другой вкладке), и тогда первый же ОПРОС привязывал
  // ссылку к вошедшему — то есть привязка случалась не при открытии, а при перечитывании,
  // и привязывался не тот, кто ссылку открыл, а тот, чья сессия оказалась на месте к этому
  // моменту. Привязка «первому открывшему» (COALESCE не переписывает) тем самым отдавалась
  // не тому, кто её первым открыл, — а тому, кто первым оказался вошедшим.
  const { rows: updated } = await pool.query<{ viewer_user_id: number | null }>(
    `UPDATE track.share
        SET view_count = view_count + CASE WHEN $4::boolean THEN 0 ELSE 1 END,
            first_viewed_at = CASE WHEN $4::boolean THEN first_viewed_at ELSE COALESCE(first_viewed_at, $2) END,
            last_viewed_at = CASE WHEN $4::boolean THEN last_viewed_at ELSE $2 END,
            viewer_user_id = CASE WHEN $4::boolean THEN viewer_user_id ELSE COALESCE(viewer_user_id, $3) END
      WHERE id = $1
      RETURNING viewer_user_id`,
    [r.share_id, now, bind ? viewerUserId : null, poll],
  );
  // Кому ссылка привязана — из базы, а не из намерения. При одновременном открытии
  // привязку получает тот, кто записался первым (COALESCE не переписывает), и второй
  // зритель увидит честное «это не твоя поездка», а не обещание, которого нет.
  const boundViewerId = updated[0]?.viewer_user_id ?? r.viewer_user_id;

  const status: TripStatus = tripStatus(r);

  const trackVisible = r.disclosed_at !== null || r.live_share;
  let track: ViewPoint[] = [];
  let trackExpired = false;
  if (trackVisible) {
    if (r.rolled_at) {
      trackExpired = true;
    } else {
      track = await loadTrack(pool, r);
    }
  }

  const messages = r.rolled_at ? [] : await listMessages(r.trip_id);
  const contactPhone = r.rolled_at ? null : await readContactPhone(r.trip_id);

  return {
    ok: true,
    view: {
      label: r.label,
      status,
      startedAt: r.started_at.toISOString(),
      endedAt: r.ended_at?.toISOString() ?? null,
      finishReason: r.finish_reason,
      lastPointAt: r.last_point_at?.toISOString() ?? null,
      lastPointAgeS: r.last_point_at ? Math.round((now.getTime() - r.last_point_at.getTime()) / 1000) : null,
      pointCount: r.point_count,
      alarmAt: r.alarm_at?.toISOString() ?? null,
      disclosedAt: r.disclosed_at?.toISOString() ?? null,
      allOkAt: r.all_ok_at?.toISOString() ?? null,
      trackVisible,
      live: r.live_share,
      track,
      trackExpired,
      boundToViewer: viewerUserId !== null && boundViewerId === viewerUserId,
      messages,
      contactPhone,
      chatClosed: r.rolled_at !== null,
    },
  };
}

/** Расшифровать точки поездки в памяти; координаты наружу — только по этому пути. */
async function loadTrack(pool: Pool, t: ShareRow): Promise<ViewPoint[]> {
  // Чтение точек — один экземпляр (`lib/track-points.ts`): там же и правило «повреждённая
  // точка пропускается, а не роняет чтение».
  const { points } = await readTripPoints(pool, {
    id: t.trip_id,
    day: t.day,
    started_at: t.started_at,
    trip_key_wrapped: t.trip_key_wrapped,
    key_epoch: t.key_epoch,
  });
  return points.map((p) => ({ lat: p.latE7 / 1e7, lng: p.lngE7 / 1e7, tMs: p.tMs, flags: p.flags }));
}

// --- «поездки знакомых» для вошедшего -------------------------------------------------

export type SharedTripSummary = {
  lookup: string;
  label: string | null;
  status: TripStatus;
  startedAt: string;
  lastViewedAt: string | null;
};

/** Строка списка «поездки знакомых» — из базы, как она лежит. */
type KnownTripRow = {
  share_id: number; trip_id: number; lookup_id: Buffer; label: string | null;
  last_viewed_at: Date | null; started_at: Date; state: number; finish_reason: string | null;
  alarm_at: Date | null; disclosed_at: Date | null;
};

/**
 * Список «поездки знакомых» — поездки ЧЕЛОВЕКА, и читается он ЦЕЛИКОМ.
 *
 * ⚠️ Потолок чтения не должен решать, какие данные увидит человек (`lib/sql-read.ts`,
 * единственный владелец правила). Здесь стоял потолок в пятьдесят строк, и он резал список
 * МОЛОЧА: поездка, которая привязана к аккаунту человека, просто не попадала в его список —
 * без всякой причины, без слова на экране и без записи в журнал. А список этот и есть то,
 * ради чего человек вошёл: «поездки знакомых» (решение владельца 2026-09-02, M0.A §8.8).
 *
 * Почему это молчание было опаснее молчания комментариев (промт КАРМАНА #1386): там обещание
 * «ВСЕ комментарии о ней» стояло на экране, и потолок делал его ложью. Здесь обещания «все» на
 * экране нет — страница списка, — но поездка всё равно ПРОПАДАЛА: человек, которому прислали
 * ссылку, открыл её, поездка появилась в его списке, а через месяц или два она из списка исчезла
 * молча, и ссылка осталась единственным способом её найти.
 *
 * ⚠️ Порядок прежний — новые сверху. Раньше это было «по времени старта поездки»
 * (`ORDER BY t.started_at DESC`), теперь — по идентификатору поездки (`t.id DESC`). Порядок тот
 * же: идентификатор поездки выдаётся при её старте, в тот же момент, что и `started_at`, —
 * а курсор по дате брать нельзя (дата по дороге к потребителю теряет микросекунды, и граница
 * страницы срезает строку — ровно тот довод, что записан у владельца чтения).
 *
 * ⚠️ У одной поездки может быть НЕСКОЛЬКО ссылок (пассажир выдал её «маме» и «Иване»), и все
 * они могут оказаться привязаны к одному человеку. Поэтому курсор — ПАРА целых: «поездка, ссылка».
 * По одной поездке курсор был бы неточен: вторая ссылка той же поездки попала бы на границу
 * страницы и потерялась бы — то есть постраничное чтение тихо съедало бы строку.
 */
export async function sharedWithUser(userId: number): Promise<SharedTripSummary[]> {
  const rows = await readAllRows<KnownTripRow>(
    trackPool(),
    (cursor) => ({
      text: `SELECT s.id AS share_id, s.lookup_id, s.label, s.last_viewed_at,
                    t.id AS trip_id, t.started_at, t.state, t.finish_reason,
                    t.alarm_at, t.disclosed_at
               FROM track.share s JOIN track.trip t ON t.id = s.trip_id
              WHERE s.viewer_user_id = $1 AND s.revoked_at IS NULL
                AND ($2::int IS NULL OR t.id < $2 OR (t.id = $2 AND s.id < $3))
              ORDER BY t.id DESC, s.id DESC`,
      values: [userId, cursor ? cursor[0] : null, cursor ? cursor[1] : null],
    }),
    (r) => [r.trip_id, r.share_id],
  );
  return rows.map((r) => ({
    lookup: b64(r.lookup_id),
    label: r.label,
    // Тот же расчёт статуса, что и на странице ссылки (`tripStatus`).
    status: tripStatus(r),
    startedAt: r.started_at.toISOString(),
    lastViewedAt: r.last_viewed_at?.toISOString() ?? null,
  }));
}
