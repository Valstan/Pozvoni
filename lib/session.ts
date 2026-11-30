// Текущий пользователь для серверных компонентов сайта.
//
// Одна точка, где страница узнаёт, кто пришёл: шапке нужно имя, гейтам — роль.
// Сломанная или чужая сессия — это гость, а не ошибка страницы.

import { cache } from "react";
import { headers } from "next/headers";

export interface SessionUser {
  id: number;
  role: "superadmin" | "user";
  /** Что показать в шапке: имя из единого входа, иначе логин. */
  label: string;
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
    const { getPayload } = await import("payload");
    const { default: config } = await import("@payload-config");
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: await headers() });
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
 * был разрешён.
 */
export async function sessionUserId(requestHeaders: Headers): Promise<number | null> {
  try {
    const { getPayload } = await import("payload");
    const { default: config } = await import("@payload-config");
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: requestHeaders });
    return user ? Number(user.id) : null;
  } catch {
    return null;
  }
}
