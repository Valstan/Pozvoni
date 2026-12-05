import { NextResponse } from "next/server";
import type { Payload } from "payload";
import { endSessionUrl, oidcConfig, publicOrigin } from "@/lib/oidc";
import { clearSessionCookies } from "@/lib/session-cookie";
import { payloadInstance } from "@/lib/payload-instance";
import { readSession } from "@/lib/session";

// Выход. POST, а не GET: ссылку на выход мог бы дёрнуть любой сторонний `<img src>`.
// Форма в шапке проходит CSP `form-action`, куда ради последнего шага добавлен хост ЕСА
// (next.config.mjs): политика проверяет и адрес редиректа после отправки формы.
//
// Сессия отзывается на сервере, не только кука: у Payload сессии живут в `users.sessions`,
// и без отзыва украденный токен работал бы до истечения.
//
// Последний шаг — выход из единого входа: гасим свою сессию и уводим человека на
// `end_session` ЕСА, иначе его кука там осталась бы живой и молча вернула бы его
// авторизованным (владелец, 2026-09-03). Отказ ЕСА выход у нас не отменяет.
//
// Имя куки — константа, а не значение из конфига, добытое внутри `try`: если бы конфиг
// или база не поднялись, роут гасил бы не ту куку и человек, нажавший «выйти», остался
// бы вошедшим. Кука снимается всегда, отзыв сессии — когда есть что отзывать.

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const { origin } = publicOrigin(request);

  // ⚠️ Экземпляр Payload — у владельца (`payloadInstance`, `lib/payload-instance.ts`): правило
  // было написано в семнадцати местах, и здесь оно было своим.
  let payload: Payload | null = null;
  try {
    payload = await payloadInstance();
  } catch {
    // Payload не поднялся — журналить нечем (служба в целом не работает). Куку снимаем.
  }
  if (payload) {
    try {
      // ⚠️ «Кто пришёл» — у владельца (`readSession`, `lib/session.ts`): правило было написано
      // в десяти местах, и здесь оно было своим.
      const user = await readSession(payload, request.headers);
      const sid = user?._sid;
      if (user && sid) {
        const live = (user.sessions ?? []).filter((s) => s.id !== sid);
        await payload.update({
          collection: "users",
          id: user.id,
          data: { sessions: live },
          overrideAccess: true,
        });
      }
    } catch (e) {
      // ⚠️ Отзыв НЕ УДАЛСЯ — и раньше это молча проглатывалось. Человек уходил со страницы
      // «вышедшим», а серверная сессия оставалась жить: токен продолжал работать до истечения,
      // — а шапка этого роута говорит, что ради отзыва сессии он и нужен («без отзыва украденный
      // токен работал бы до истечения»). Теперь об этом — в журнале службы, громко.
      payload.logger.error(
        `выход: сессию отозвать не удалось: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Своя сессия погашена — теперь единый вход. Если он недоступен или выхода не объявляет,
  // человек всё равно уходит на главную уже вышедшим у нас: свой выход не должен зависеть
  // от чужой службы.
  let target = new URL("/", origin).toString();
  const cfg = oidcConfig();
  if (cfg) {
    try {
      target = (await endSessionUrl(cfg)) ?? target;
    } catch {
      // ЕСА не ответил — выходим хотя бы у себя.
    }
  }

  return clearSessionCookies(NextResponse.redirect(target, 303));
}
