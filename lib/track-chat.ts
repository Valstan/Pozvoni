// Чат на странице поездки — спринт 6 (решение владельца 2026-08-29: строить, ОРИ-риск
// принят явно, M0.A §7.6/§9.3).
//
// Зачем: контакт, открывший ссылку, пишет уехавшему «где ты? / выезжаю / уже подъезжаю»,
// не зная его номера, а пассажир отвечает с экрана записи. Переписка — часть поездки:
// шифруется её ключом (тот же конвертный контур, что и точки), живёт до свёртки
// поездки и удаляется вместе с сырьём (M0.A §3–4). Это не мессенджер: истории между
// поездками нет, аккаунтов нет, вложений нет.
//
// Кнопки «позвонить» / «SMS» — деградация, работающая и без чата: пассажир МОЖЕТ (не
// обязан) оставить номер для связи на эту поездку; он шифруется тем же ключом и умирает
// со свёрткой. Контакт, который и так знает номер, его не увидит дважды — увидит кнопку.

import type { Pool } from "pg";
import { trackPool } from "./track-db.ts";
import { openMessage, openTripField, sealMessage, sealTripField, unwrapTripKey } from "./track-crypto.ts";
import { authorizeWrite } from "./track-trips.ts";
import { checkShareAccess } from "./track-access.ts";
import { chatTextProblem, MAX_CONTACT_PHONE, MAX_PER_TRIP } from "./track-limits.ts";
import { phoneDigits } from "./phone-key.ts";

// Предел длины сообщения и правило его приёмки живут в `lib/track-limits.ts` — одном чистом
// месте, откуда их берут и сервер, и клиент (поле ввода в чате).
//
// ⚠️ Потолок переписки (`MAX_PER_TRIP`) живёт там же — и он ОДИН и на запись, и на чтение.
// Раньше он стоял здесь локальной константой, а окно чтения было отдельным числом (200) в
// параметре `listMessages`. Два числа означали одно и то же («сколько сообщений в поездке»),
// и разойтись они могли молча: при 201 сообщении первые сто были не видны НИКОМУ — их
// шифровали, считали по ним лимит записи, хранили по сроку и удаляли вместе с сырьём, — но
// показать их не мог никто. Теперь потолок один, и берётся он у владельца.

export type Author = "passenger" | "contact";
const AUTHOR_CODE: Record<Author, number> = { passenger: 1, contact: 2 };

export type ChatMessage = {
  seq: number;
  at: string;
  author: Author;
  /** Подпись ссылки, через которую написал контакт («маме»); у пассажира — null. */
  via: string | null;
  text: string;
};

type TripKeyRow = { id: number; started_at: Date; trip_key_wrapped: Buffer; key_epoch: number; rolled_at: Date | null };

/**
 * Строка поездки — БЕЗ разворачивания ключа.
 *
 * ⚠️ Зачем отдельно. Ключ поездки бывает СТЁРТ: холодный слой живёт 6 месяцев, и
 * `pruneFolded` (`lib/track-maintenance.ts`) обнуляет `trip_key_wrapped` — то есть
 * переписку этой поездки больше не прочитать НИКОГДА. Развернуть такой ключ нельзя:
 * `unwrapTripKey` бросает, и исключение уходило наружу пятисоткой.
 *
 * Поэтому строка читается сначала, а ключ разворачивается отдельно и только когда он
 * ещё есть: «переписки нет» — это ответ, а не падение.
 *
 * ⚠️ `lock` — тот же запрос берёт ЗАМОК на строку (`FOR UPDATE`). Раньше это были два
 * запроса: сначала `SELECT id FROM track.trip … FOR UPDATE`, результат которого
 * ВЫБРАСЫВАЛСЯ, а потом ещё один `SELECT` тех же полей. То есть строка поездки читалась
 * дважды на каждое сообщение, а замок брался запросом, который ничего не приносил, —
 * ровно тот класс, что уже закрыт в `lib/track-share.ts` («строка поездки читалась дважды:
 * здесь — на проверке права, и ещё раз — на свойстве»). Теперь замок и чтение — один
 * запрос, и лишний круглёт к базе (пул общий с приёмом точек, `max: 4`) ушёл.
 */
async function tripRow(
  c: { query: Pool["query"] },
  tripId: number,
  lock = false,
): Promise<TripKeyRow | null> {
  const { rows } = await c.query<TripKeyRow>(
    `SELECT id, started_at, trip_key_wrapped, key_epoch, rolled_at
       FROM track.trip WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [tripId],
  );
  return rows[0] ?? null;
}

/**
 * Ключ поездки из строки. `null` — ключа нет: переписка этой поездки стёрта холодным
 * слоем и не будет прочитана никогда.
 *
 * Пустой `trip_key_wrapped` — это Ровно стёртый ключ (`'\x'::bytea`), и это проверяется
 * явно, а не «поймать исключение»: не подан мастер-ключ эпохи — это поломка настройки,
 * и она обязана остаться громкой.
 */
function tripKey(t: TripKeyRow): { key: Buffer; startedMs: number } | null {
  if (!t.trip_key_wrapped || t.trip_key_wrapped.length === 0) return null;
  return {
    key: unwrapTripKey(t.trip_key_wrapped, t.id, t.key_epoch),
    startedMs: t.started_at.getTime(),
  };
}

/** Записать сообщение. seq берётся под блокировкой строки поездки — без гонок. */
async function insertMessage(
  tripId: number,
  author: Author,
  shareId: number | null,
  text: string,
  now = new Date(),
): Promise<{ ok: true; seq: number } | { ok: false; reason: "not_found" | "closed" | "too_short" | "too_long" | "too_many" }> {
  // ⚠️ Приёмка текста — общим правилом (`chatTextProblem`, `lib/track-limits.ts`), а не своей
  // копией: правило было написано в трёх местах и в двух видах (сырой текст и нормализованный),
  // и модуль путал «сообщения нет» с «слишком длинное» — то есть на вопрос человека отвечал
  // неправдой. Причина теперь честная, и она одна на обоих путях — от пассажира и от контакта.
  const problem = chatTextProblem(text);
  if (problem) return { ok: false, reason: problem === "empty" ? "too_short" : "too_long" };
  // А в базу кладётся НОРМАЛИЗОВАННЫЙ текст: пробелы схлопнуты, края обрезаны. Это форма
  // хранения, а не приёмка, — правило приёмки выше.
  const clean = text.replace(/\s+/g, " ").trim();

  const pool = trackPool();
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Строка поездки читается ОДИН раз — и тем же запросом берётся её замок
    // (`tripRow(…, lock)`): раньше здесь стоял отдельный `SELECT id … FOR UPDATE`,
    // результат которого выбрасывался, а строка читалась вторым запросом.
    const t = await tripRow(c, tripId, true);
    if (!t) { await c.query("ROLLBACK"); return { ok: false, reason: "not_found" }; }
    // Свёрнутая поездка — переписка уже удалена, писать некуда.
    if (t.rolled_at) { await c.query("ROLLBACK"); return { ok: false, reason: "closed" }; }
    // ⚠️ Ключ стёрт (холодный слой, 6 месяцев) — переписки этой поездки больше нет.
    // Раньше здесь ключ разворачивался ВЫШЕ, и исключение вылетало наружу: человек,
    // писавший в чат поездки шестимесячной давности, получал 500 вместо «переписка
    // закрыта». Теперь это тот же «закрыто», что и у свёрнутой поездки.
    const k = tripKey(t);
    if (!k) { await c.query("ROLLBACK"); return { ok: false, reason: "closed" }; }
    const { rows: [m] } = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM track.message WHERE trip_id = $1`, [tripId],
    );
    if (m.n >= MAX_PER_TRIP) { await c.query("ROLLBACK"); return { ok: false, reason: "too_many" }; }
    const { rows: [s] } = await c.query<{ seq: number }>(
      `SELECT COALESCE(max(seq), -1) + 1 AS seq FROM track.message WHERE trip_id = $1`, [tripId],
    );
    await c.query(
      `INSERT INTO track.message (trip_id, seq, share_id, author, at, body) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tripId, s.seq, shareId, AUTHOR_CODE[author], now, sealMessage(k.key, tripId, s.seq, k.startedMs, clean)],
    );
    await c.query("COMMIT");
    return { ok: true, seq: s.seq };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Пассажир пишет с экрана записи — право даёт writeToken поездки. */
export async function passengerSend(tripId: number, writeToken: string, text: string) {
  if (!(await authorizeWrite(tripId, writeToken))) return { ok: false as const, reason: "not_found" as const };
  return insertMessage(tripId, "passenger", null, text);
}

/** Контакт пишет со страницы ссылки — право даёт verifier или привязанная сессия. */
export async function contactSend(lookup: Buffer, verifier: string | null, viewerUserId: number | null, text: string) {
  const a = await checkShareAccess(lookup, verifier, viewerUserId);
  if (!a.ok) return { ok: false as const, reason: a.reason };
  return insertMessage(a.tripId, "contact", a.shareId, text);
}

/**
 * Переписка поездки, расшифрованная в памяти; после свёртки — пусто.
 *
 * ⚠️ Окно чтения — это потолок записи (`MAX_PER_TRIP`), а не своё число. Смысл ровно
 * такой: всё, что можно написать, обязано быть видно. Окно было меньше потолка (200 при
 * 300), и первые сто сообщений поездки не видел НИКТО — ни пассажир, ни контакт по ссылке:
 * их шифровали, считали по ним лимит записи и хранили по сроку, а в список они не попадали.
 * Клиент перезаписывает список ответом целиком (`components/ShareTripPanel.tsx`), то есть
 * добраться до старых сообщений было нечем.
 */
export async function listMessages(tripId: number, limit = MAX_PER_TRIP): Promise<ChatMessage[]> {
  const pool = trackPool();
  const t = await tripRow(pool, tripId);
  if (!t || t.rolled_at) return [];
  // Ключ стёрт холодным слоем — переписки больше нет, и разворачивать нечего.
  const k = tripKey(t);
  if (!k) return [];
  const { rows } = await pool.query<{ seq: number; at: Date; author: number; body: Buffer; label: string | null }>(
    `SELECT m.seq, m.at, m.author, m.body, s.label
       FROM track.message m LEFT JOIN track.share s ON s.id = m.share_id
      WHERE m.trip_id = $1 ORDER BY m.seq DESC LIMIT $2`,
    [tripId, limit],
  );
  const out: ChatMessage[] = [];
  for (const r of rows.reverse()) {
    try {
      out.push({
        seq: r.seq,
        at: r.at.toISOString(),
        author: r.author === 1 ? "passenger" : "contact",
        via: r.author === 2 ? r.label : null,
        text: openMessage(k.key, tripId, r.seq, k.startedMs, r.body),
      });
    } catch {
      /* повреждённое сообщение — пропускаем, не роняем страницу */
    }
  }
  return out;
}

export async function passengerMessages(tripId: number, writeToken: string): Promise<ChatMessage[] | null> {
  if (!(await authorizeWrite(tripId, writeToken))) return null;
  return listMessages(tripId);
}

// --- номер для связи (деградация чата) ---------------------------------------------

/** Пассажир оставляет номер на эту поездку; пустая строка — убрать. Шифруется ключом поездки. */
export async function setContactPhone(tripId: number, writeToken: string, phone: string): Promise<boolean> {
  if (!(await authorizeWrite(tripId, writeToken))) return false;
  const digits = phoneDigits(phone).slice(0, MAX_CONTACT_PHONE);
  const pool = trackPool();
  const t = await tripRow(pool, tripId);
  if (!t) return false;
  // Ключ стёрт холодным слоем — номер сохранить нечем (и сохранять некуда: переписка
  // этой поездки давно удалена). Раньше здесь ключ разворачивался, и исключение уходило
  // наружу пятисоткой.
  const k = tripKey(t);
  if (!k) return false;
  await pool.query(`UPDATE track.trip SET contact_phone_enc = $2 WHERE id = $1`, [
    tripId,
    digits ? sealTripField(k.key, "phone", tripId, k.startedMs, Buffer.from(digits, "utf8")) : null,
  ]);
  return true;
}

export async function readContactPhone(tripId: number): Promise<string | null> {
  const pool = trackPool();
  const { rows } = await pool.query<TripKeyRow & { contact_phone_enc: Buffer | null }>(
    `SELECT id, started_at, trip_key_wrapped, key_epoch, rolled_at, contact_phone_enc FROM track.trip WHERE id = $1`,
    [tripId],
  );
  const t = rows[0];
  if (!t?.contact_phone_enc) return null;
  try {
    const key = unwrapTripKey(t.trip_key_wrapped, t.id, t.key_epoch);
    return openTripField(key, "phone", t.id, t.started_at.getTime(), t.contact_phone_enc).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Регламент: переписка и номер умирают вместе с сырьём — при свёртке поездки. Вызывается
 * из часового тика; идемпотентно. Пишет в журнал уничтожения, как и всё остальное.
 */
export async function pruneChat(pool: Pool): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const del = await c.query(
      `DELETE FROM track.message m USING track.trip t WHERE t.id = m.trip_id AND t.rolled_at IS NOT NULL`,
    );
    const ph = await c.query(
      `UPDATE track.trip SET contact_phone_enc = NULL WHERE rolled_at IS NOT NULL AND contact_phone_enc IS NOT NULL`,
    );
    const n = (del.rowCount ?? 0) + (ph.rowCount ?? 0);
    if (n > 0) {
      await c.query(
        `INSERT INTO track.erasure_log (action, basis, target, rows_est, detail)
         VALUES ('prune_chat', 'retention_30d', 'track.message', $1, $2)`,
        [del.rowCount ?? 0, JSON.stringify({ phones: ph.rowCount ?? 0 })],
      );
    }
    await c.query("COMMIT");
    return n;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
