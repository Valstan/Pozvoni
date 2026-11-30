// Право доступа к поездке по ссылке — verifier из фрагмента или привязанная сессия.
//
// ⚠️ Модуль выделен не для порядка, а чтобы разорвать круг импортов. `lib/track-share.ts`
// показывает переписку и зовёт `lib/track-chat.ts`, а `lib/track-chat.ts` спрашивает право
// доступа и звал `lib/track-share.ts`. Два модуля, которые импортируют друг друга, —
// это не «просто цикл»: правка в одном ломает другой, а по diff'у это не видно. Правила
// собраны здесь, и оба модуля зависят от этого места, а не друг от друга.
//
// Правило одно и оно же на всех путях: ссылка открывается либо предъявленным verifier'ом
// (фрагмент `#…` адреса, который знает только пассажир), либо сессией того, кто уже
// открыл эту ссылку с ключом. Отозванная ссылка не открывается ни так, ни иначе.

import { equalSecret, secretHash } from "./track-crypto.ts";
import { trackPool } from "./track-db.ts";

export type ShareAccess =
  | { ok: true; shareId: number; tripId: number }
  | { ok: false; reason: "not_found" | "revoked" | "forbidden" };

/** Ровно те поля строки ссылки, из которых решается право. */
export type ShareAccessRow = {
  verifier_hash: Buffer;
  revoked_at: Date | null;
  viewer_user_id: number | null;
};

/**
 * Решение по праву — одно на просмотр ссылки и на права контакта (чат).
 *
 * ⚠️ ПОРЯДОК ПРОВЕРОК ЗНАЧИМ: сперва «свой ли ключ», потом «отозвана ли ссылка».
 * Наоборот получилось бы, что отозванная ссылка отвечает «неверный ключ» вместо
 * «отозвана», и человек не понял бы, что её отозвали нарочно.
 *
 * `byVerifier` отдаётся наружу: по нему ссылка привязывается к вошедшему знакомому —
 * привязка должна идти по первому открытию С КЛЮЧОМ, а сессия без ключа привязки не
 * даёт (иначе знакомый, которому переслали одну ссылку, привязывал бы к себе все).
 */
export function judgeShareAccess(
  row: ShareAccessRow,
  verifier: string | null,
  viewerUserId: number | null,
):
  | { ok: true; byVerifier: boolean }
  | { ok: false; reason: "not_found" | "revoked" | "forbidden" } {
  const byVerifier = verifier !== null && equalSecret(secretHash(verifier), row.verifier_hash);
  const bySession = viewerUserId !== null && row.viewer_user_id === viewerUserId;
  if (!byVerifier && !bySession) return { ok: false, reason: "forbidden" };
  if (row.revoked_at) return { ok: false, reason: "revoked" };
  return { ok: true, byVerifier };
}

/**
 * Право по ссылке без учёта просмотра — для чата и любых действий контакта.
 * Та же логика, что у просмотра: verifier из фрагмента либо привязанная сессия.
 */
export async function checkShareAccess(
  lookup: Buffer,
  verifier: string | null,
  viewerUserId: number | null,
): Promise<ShareAccess> {
  const { rows } = await trackPool().query<ShareAccessRow & { id: number; trip_id: number }>(
    `SELECT id, trip_id, verifier_hash, revoked_at, viewer_user_id FROM track.share WHERE lookup_id = $1`,
    [lookup],
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: "not_found" };
  const v = judgeShareAccess(row, verifier, viewerUserId);
  if (!v.ok) return { ok: false, reason: v.reason };
  return { ok: true, shareId: row.id, tripId: row.trip_id };
}
