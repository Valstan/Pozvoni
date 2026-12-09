import { NextResponse } from "next/server";
import { authorizeUrl, oidcConfig, pkceChallenge } from "@/lib/oidc";
import { esaLinkAllowed } from "@/lib/esa-link-rule";
import { flowCookieOptions, newFlow, type FlowState } from "@/lib/oidc-flow";
import { safeNext } from "@/lib/safe-next";
import { sessionUserAsGuest } from "@/lib/session";

// Начало входа через ЕСА.
//
// Два режима, и выбирает их не параметр, а факт сессии:
//  - гость → `login`: после возврата ищем пользователя по `sub`;
//  - вошедший → `link`: после возврата привязываем `sub` к ЕГО учётке.
//
// Незнакомый `sub` в режиме `login` создаёт посетителя (роль `user`) — решение владельца
// 2026-09-02. Персонал, вошедший паролем, привязывает свой `sub` в режиме `link`, иначе
// первый вход через ЕСА завёл бы ему второй, посетительский аккаунт.

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const cfg = oidcConfig();
  if (!cfg) return new NextResponse("Not Found", { status: 404 });

  let mode: FlowState["mode"] = "login";
  let userId: number | undefined;
  // ⚠️ «Кто пришёл» — у владельца (`sessionUserAsGuest`, `lib/session.ts`): правило было
  // написано в десяти местах, и здесь оно было своим. Политика МЯГКАЯ: сломанная сессия —
  // гость, и вход продолжается как гостевой (как и раньше здесь).
  const user = await sessionUserAsGuest(request.headers);
  // `link` — только персоналу (`lib/esa-link-rule.ts`): режим не привязывает
  // `sub`, а сливает две учётки, переносит владение карточками и удаляет посетительскую
  // оболочку. Посетителю с живой сессией раньше выдавался именно он, и этого было
  // достаточно, чтобы снести чужую учётку мимо всех гейтов (аудит write-authz, 2026-09-30).
  if (user && esaLinkAllowed((user as { role?: string }).role)) {
    mode = "link";
    userId = Number(user.id);
  }

  // ⚠️ Проход входа (state, nonce, PKCE-верификатор) порождает ВЛАДЕЛЕЦ прохода
  // (`newFlow`, `lib/oidc-flow.ts`) — вместе с именем куки. Раньше проход собирался здесь,
  // а кука была ОДНА на весь браузер: второй `/start` затирал `state` первого, и оба
  // входа падали (см. `lib/oidc-flow.ts`).
  //
  // ⚠️ Адрес возврата — по правилу владельца (`safeNext`, `lib/safe-next.ts`): и здесь, и
  // у владельца прохода (правило одно, применение идемпотентное — адрес проверяется
  // дважды, и уйти с нашего хоста нельзя ни через одну из проверок).
  const { flow, cookieName } = newFlow({
    mode,
    userId,
    next: safeNext(new URL(request.url).searchParams.get("next")),
  });

  let target: string;
  try {
    target = await authorizeUrl(cfg, {
      state: flow.state,
      nonce: flow.nonce,
      codeChallenge: await pkceChallenge(flow.verifier),
    });
  } catch {
    return new NextResponse("Единый вход сейчас недоступен. Попробуйте позже.", {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const res = NextResponse.redirect(target, 302);
  // ⚠️ Кука — СВОЯ у этого прохода, названная по его `state`: вторая вкладка пишет другую
  // и первый проход от этого не страдает.
  res.cookies.set(cookieName, JSON.stringify(flow), flowCookieOptions(request));
  return res;
}
