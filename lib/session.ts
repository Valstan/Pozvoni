// Текущий пользователь для серверных компонентов сайта и «кто пришёл» для роутов.
//
// Одна точка, где страница узнаёт, кто пришёл: шапке нужно имя, гейтам — роль.
// Сломанная или чужая сессия — это гость, а не ошибка страницы.
//
// ⚠️ Модуль — ВЛАДЕЛЕЦ правила «кто пришёл». Правило это было написано в ДЕСЯТИ местах:
// `lib/session.ts` (дважды — в одном файле), `lib/track-gate.ts`, `lib/market.ts` и семь
// роутов (`claim`, `cabinet`, `order`, `account/delete`, `auth/oidc/start`,
// `auth/oidc/callback`, `auth/logout`). Везде это одно и то же: `payload.auth({ headers })`
// и разбор того, кто пришёл. Теперь оно живёт здесь, а потребители берут его отсюда.

import { cache } from "react";
import type { Payload } from "payload";
import type { User } from "../payload-types.ts";
import { payloadInstance } from "./payload-instance.ts";

export interface SessionUser {
  id: number;
  role: "superadmin" | "user";
  /** Что показать в шапке: имя из единого входа, иначе логин. */
  label: string;
}

/**
 * Вошедший — как его видит Payload.
 *
 * ⚠️ `_sid` — идентификатор живой сессии, который Payload кладёт в пользователя, когда у
 * коллекции включены сессии. Нужен ровно одному месту — выходу (`app/(app)/api/auth/logout`),
 * где сессию надо ОТЗЫВАТЬ, а не просто опознать. В типе `User` его нет, поэтому он назван
 * здесь явно: приведение вида «как будто поле есть» живёт у владельца правила, а не у
 * потребителя.
 */
export type SessionUserRaw = User & { _sid?: string };

/**
 * Прочитать сессию под уже поднятым Payload.
 *
 * ⚠️ Зачем отдельная функция, а не только две готовые. Место, которому нужен и экземпляр
 * Payload, и вошедший (выход: отозвать сессию), не может взять «вошедшего» безPayload — и
 * поднимать Payload второй раз только ради этого. Поэтому чтение сессии живёт отдельно, а
 * две готовые функции — его обёртки.
 */
export async function readSession(
  payload: Payload,
  requestHeaders: Headers,
): Promise<SessionUserRaw | null> {
  const { user } = await payload.auth({ headers: requestHeaders });
  return (user as SessionUserRaw | null) ?? null;
}

/**
 * Вошедший — по заголовкам запроса.
 *
 * ⚠️ `null` — вошедшего нет (гость). Ошибка чтения сессии УХОДИТ НАВЕРХ исключением: «сессии
 * нет» и «сессию не прочитали» — разные вещи, и путать их нельзя. Тот же довод, что у
 * `lib/entry-read.ts` для записи справочника: там `null` значит «записи нет», а ошибка
 * чтения уходит наверх, чтобы потребитель не выдал отказ базы за «карточку удалили».
 *
 * Раньше это различие держалось на разных копиях правила: `api/claim` и `api/cabinet`
 * роняли ошибку наружу пятисоткой, `api/order` и `api/auth/oidc/start` съедали её и считали
 * человека гостем, а `lib/session.ts` — снова гостем. Теперь политика названа явно и
 * выбирается потребителем: строгая (эта) или мягкая (`sessionUserAsGuest`).
 */
export async function sessionUser(requestHeaders: Headers): Promise<SessionUserRaw | null> {
  const payload = await payloadInstance();
  return await readSession(payload, requestHeaders);
}

/**
 * Вошедший — по заголовкам запроса, но ошибка чтения сессии ТОЖЕ «гость».
 *
 * ⚠️ Где это нужно. Есть места, где сломанная сессия равна гостю: вызов с адресом
 * (`/api/order` — вход не обязателен), начало входа через ЕСА (`/api/auth/oidc/start` —
 * сломанная сессия это гость, а не поломка), просмотр поездки по ссылке и звёзды
 * (`/api/t/<lookup>`, `/api/rate`).
 *
 * ⚠️ Чего эта функция НЕ делает: она не различает «гостя» и «непрочитанную сессию» — обе
 * причины дают `null`. Места, где различие важно, берут строгий `sessionUser`.
 */
export async function sessionUserAsGuest(requestHeaders: Headers): Promise<SessionUserRaw | null> {
  try {
    return await sessionUser(requestHeaders);
  } catch {
    return null;
  }
}

/**
 * ⚠️ Обёрнута в `cache()` не ради скорости, а потому что с 2026-09-10 тулбар в общем
 * layout зовёт её на КАЖДОЙ странице — а `/`, `/nomera`, `/kabinet`, `/dannye` и
 * `/poezdki` зовут её же в своём теле. Без дедупликации это два `payload.auth()` за
 * один рендер: две проверки одной и той же куки, два запроса к базе. `cache()` из React
 * действует в пределах одного запроса и ключуется по аргументам — их здесь нет, значит
 * попадание всегда.
 */
export const currentUser = cache(async function currentUser(): Promise<SessionUser | null> {
  try {
    // ⚠️ `next/headers` — ДИНАМИЧЕСКИМ импортом, а не в шапке файла. Модуль зовут и гейты
    // (`scripts/check-track.mjs` — через `lib/track-gate.ts`), а обычный node не резолвит
    // `next/headers` (алиас сборщика без расширения): статический импорт упал бы на импорте
    // модуля, то есть гейт перестал бы запускаться вовсе. Динамический импорт выполняется
    // только там, где заголовки реально нужны, — то есть на сервере.
    const { headers } = await import("next/headers");
    const payload = await payloadInstance();
    const user = await readSession(payload, await headers());
    if (!user) return null;
    return {
      id: Number(user.id),
      role: user.role,
      label: user.name?.trim() || user.username,
    };
  } catch {
    return null;
  }
});

/**
 * Id вошедшего — для путей, где сессия нужна точечно, а не «для всей страницы».
 *
 * Отдельная от `currentUser` функция по двум причинам. Первая: `currentUser` берёт
 * заголовки из контекста запроса Next и дедуплицируется `cache()`, а здесь нужен явный
 * `headers` — роут получает их своим аргументом, и это другой вход. Вторая: нужен не
 * человек, а число — правилам доступа нужен id, а имя и роль здесь лишние.
 *
 * ⚠️ Ошибка разбора куки — это «гость», а не «ошибка сервера». Сломанная сессия не должна
 * ронять страницу, и уж тем более отменять анонимное действие: голос без входа и раньше
 * был разрешён. Поэтому здесь МЯГКАЯ политика — та же, что у `sessionUserAsGuest`.
 */
export async function sessionUserId(requestHeaders: Headers): Promise<number | null> {
  const user = await sessionUserAsGuest(requestHeaders);
  return user ? Number(user.id) : null;
}
