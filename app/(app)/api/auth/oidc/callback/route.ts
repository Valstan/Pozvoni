import { NextResponse } from "next/server";
import { exchangeCode, oidcConfig, publicOrigin, randomToken, type Identity } from "@/lib/oidc";
import { esaLinkAllowed } from "@/lib/esa-link-rule";
import { FLOW_COOKIE, decodeFlowCookie, flowCookieOptions, parseFlow } from "@/lib/oidc-flow";
import { issuePayloadSession } from "@/lib/oidc-session";
import { nextUrl } from "@/lib/safe-next";
import { SESSION_COOKIE_OPTIONS } from "@/lib/session-cookie";
import type { User } from "@/payload-types";
import { payloadInstance } from "@/lib/payload-instance";
import { readSession } from "@/lib/session";

// Возврат из ЕСА. Единственный redirect_uri клиента — сверяется на их стороне
// байт-в-байт, поэтому живёт только на корневом домене.
//
// Ответы словами, а не кодами: сюда приходит человек из браузера, и «403» ему ничего
// не скажет. Но и подробностей нет: что именно не сошлось (state, nonce, подпись) —
// в лог, не на экран.

export const dynamic = "force-dynamic";

function page(text: string, status: number) {
  return new NextResponse(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * Логин для автосозданного посетителя. Логин обязателен у коллекции, а человеку он не
 * нужен — он входит через ЕСА. Берём хэш `sub`, а не сам `sub`: логин виден персоналу
 * в списке пользователей, а идентификатор чужой системы там ни к чему.
 */
async function usernameFor(sub: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub));
  return `esa_${Buffer.from(digest).toString("hex").slice(0, 16)}`;
}

export async function GET(request: Request) {
  const cfg = oidcConfig();
  if (!cfg) return new NextResponse("Not Found", { status: 404 });

  const url = new URL(request.url);
  const { origin } = publicOrigin(request);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieHeader = request.headers.get("cookie") ?? "";
  const rawFlow = cookieHeader
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${FLOW_COOKIE}=`))
    ?.slice(FLOW_COOKIE.length + 1);
  const flow = parseFlow(decodeFlowCookie(rawFlow));

  // Кука прохода одноразовая: что бы ни случилось дальше, второй раз она не сработает.
  const clear = (res: NextResponse) => {
    res.cookies.set(FLOW_COOKIE, "", { ...flowCookieOptions(request), maxAge: 0 });
    return res;
  };

  if (url.searchParams.get("error")) {
    return clear(page("Вход через единый вход не состоялся. Можно попробовать ещё раз.", 400));
  }
  if (!code || !state || !flow || state !== flow.state) {
    return clear(page("Сеанс входа не найден или устарел. Начните вход заново.", 400));
  }

  // ⚠️ Экземпляр Payload — у владельца (`payloadInstance`, `lib/payload-instance.ts`): правило
  // было написано в семнадцати местах, и здесь оно было своим.
  const payload = await payloadInstance();

  let identity: Identity;
  try {
    identity = await exchangeCode(cfg, code, flow.verifier, flow.nonce);
  } catch (e) {
    payload.logger.warn(`oidc: обмен кода не прошёл: ${e instanceof Error ? e.message : e}`);
    return clear(page("Единый вход не подтвердил личность. Начните вход заново.", 400));
  }

  const bySub = await payload.find({
    collection: "users",
    where: { oidcSub: { equals: identity.sub } },
    limit: 1,
    overrideAccess: true,
  });
  let linked = bySub.docs[0] as User | undefined;

  if (flow.mode === "link") {
    // Привязка: живая сессия обязана быть и совпадать с тем, кто её начинал.
    //
    // ⚠️ «Кто пришёл» — у владельца (`readSession`, `lib/session.ts`): правило было написано
    // в десяти местах. Политика СТРОГАЯ: ошибка чтения сессии уходит наверх (пятисотка) —
    // как и раньше здесь.
    const user = await readSession(payload, request.headers);
    if (!user || Number(user.id) !== flow.userId) {
      return clear(page("Сессия истекла, привязка не выполнена. Войдите и повторите.", 401));
    }
    // Гейт по роли, а не только по живой сессии: ниже эта ветка переносит владение
    // карточками и удаляет посетительскую учётку мимо access-правил Payload.
    // см. esaLinkAllowed в lib/esa-link-rule.ts — тем же правилом `start` решает, какой
    // режим выдать.
    if (!esaLinkAllowed((user as { role?: string }).role)) {
      return clear(page("Привязка единого входа доступна только сотрудникам.", 403));
    }
    if (linked && Number(linked.id) !== Number(user.id)) {
      if (linked.role !== "user") {
        return clear(page("Этот аккаунт единого входа уже привязан к другому сотруднику.", 409));
      }
      // Этим аккаунтом ЕСА уже входили как посетитель (так вышло у владельца в первый
      // же день). Убираем оболочку, чтобы не просить удалять её руками.
      //
      // ⚠️ «Пустая оболочка без данных» — это было верно 2026-09-02 и перестало быть верным
      // со спринтом 8: на посетительской учётке может висеть владение карточкой бизнеса
      // (`entries.owner_id`, объявлен `ON DELETE SET NULL`). Удалить её молча — снять
      // владельца с карточки вместе с кабинетом и работниками. Человек тот же самый,
      // поэтому владение ПЕРЕНОСИМ на выжившую учётку, а не теряем.
      //
      // Заявки оболочки не переносим: на `market.claim` висит UNIQUE (entry_id, user_id),
      // и перенос упал бы, если у сотрудника заявка на ту же карточку уже есть. Их уберёт
      // хук `afterDelete` коллекции `users` (тот же `detachUserReferences`, что и у срока),
      // а `sweepOrphanUserRefs` в часовом регламенте подметает висячие ссылки независимо от
      // того, кто удалил человека, — инвариант «после удаления не остаётся висячих ссылок»
      // держится не на одном пути.
      const { trackPool } = await import("@/lib/track-db");
      await trackPool().query(`UPDATE "entries" SET "owner_id" = $1 WHERE "owner_id" = $2`, [
        Number(user.id),
        Number(linked.id),
      ]);
      await payload.delete({ collection: "users", id: linked.id, overrideAccess: true });
      payload.logger.info(`oidc: посетитель ${linked.id} слит в сотрудника ${user.id}`);
      linked = undefined;
    }
    if (!linked) {
      await payload.update({
        collection: "users",
        id: user.id,
        data: { oidcSub: identity.sub },
        overrideAccess: true,
      });
      payload.logger.info(`oidc: пользователь ${user.id} привязал единый вход`);
    }
    // Адрес возврата собирает `nextUrl` — единственное место, где он строится вообще.
    // Путь проверен правилом `safeNext` (по форме И по результату), а куку прохода можно
    // подсунуть: адрес перепроверяется ещё раз, и уйти с нашего домона нельзя.
    return clear(NextResponse.redirect(nextUrl(origin, flow.next, "/admin"), 302));
  }

  if (!linked) {
    // Первый вход — аккаунт создаётся сам (решение владельца 2026-09-02). Роль —
    // посетитель; в админку такой пользователь не попадает, поездки не пишет.
    // Пароль обязателен у коллекции, но никому не известен и нигде не показывается:
    // единственный способ входа для этого аккаунта — единый вход.
    linked = (await payload.create({
      collection: "users",
      data: {
        username: await usernameFor(identity.sub),
        password: randomToken(48),
        role: "user",
        name: identity.name ?? undefined,
        oidcSub: identity.sub,
      },
      overrideAccess: true,
    })) as User;
    payload.logger.info(`oidc: создан посетитель ${linked.id}`);
  } else if (identity.name && identity.name !== linked.name) {
    // Имя в ЕСА могло смениться — шапка должна показывать актуальное.
    await payload.update({
      collection: "users",
      id: linked.id,
      data: { name: identity.name },
      overrideAccess: true,
    });
    linked = { ...linked, name: identity.name };
  }

  const session = await issuePayloadSession(payload, linked);
  const fallback = linked.role === "superadmin" ? "/admin" : "/";
  const res = NextResponse.redirect(nextUrl(origin, flow.next, fallback), 302);
  res.cookies.set(session.cookieName, session.token, {
    ...SESSION_COOKIE_OPTIONS,
    expires: session.expiresAt,
  });
  payload.logger.info(`oidc: пользователь ${linked.id} вошёл через единый вход`);
  return clear(res);
}
