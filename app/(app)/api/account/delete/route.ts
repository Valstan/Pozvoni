import { NextResponse } from "next/server";
import { eraseUser, ownsEntries } from "@/lib/account-retention";
import { publicOrigin } from "@/lib/oidc";
import { clearSessionCookies } from "@/lib/session-cookie";
import { trackPool } from "@/lib/track-db";
import { payloadInstance } from "@/lib/payload-instance";
import { readSession } from "@/lib/session";

// Удаление собственного аккаунта по просьбе человека (решение владельца 2026-09-03).
//
// До этого удаление раньше срока делалось «просьбой персоналу» — то есть человек не мог
// забрать свои данные сам, а страница `/dannye` обещала то, чего в продукте не было.
//
// POST, а не GET: удаление необратимо, и ссылку на него дёрнул бы любой сторонний
// `<img src>`. Форма проходит CSP `form-action 'self'`, как и выход.
//
// Идёт через `eraseUser` — ту же точку, что и регламент: ссылки снимаются, строка уходит в
// журнал уничтожения. Отличается только основание: `request`, а не `retention_12m`. Обещание
// «удаляем и убираем за собой» должно быть верно для обоих путей, иначе оно верно ни для
// одного.

export const dynamic = "force-dynamic";

const back = (origin: string, status: string) =>
  NextResponse.redirect(new URL(`/dannye?${status}`, origin), 303);

export async function POST(request: Request) {
  const { origin } = publicOrigin(request);

  // ⚠️ Экземпляр Payload — у владельца (`payloadInstance`, `lib/payload-instance.ts`): правило
  // было написано в семнадцати местах, и здесь оно было своим.
  const payload = await payloadInstance();
  // ⚠️ «Кто пришёл» — тоже у владельца (`readSession`, `lib/session.ts`): правило было написано
  // в десяти местах. Политика СТРОГАЯ: ошибка чтения сессии уходит наверх (пятисотка), а не
  // «войдите» — как и раньше в этом роуте.
  const user = await readSession(payload, request.headers);

  if (!user) return back(origin, "delete=noauth");

  // Персоналу — нельзя. Учётка `superadmin` это доступ к админке и к записи поездок; её
  // удаляют осознанно из админки, а не кнопкой на странице о данных, где сотрудник может
  // оказаться просто потому, что зашёл посмотреть.
  if (user.role === "superadmin") return back(origin, "delete=staff");

  const pool = trackPool();
  if (await ownsEntries(pool, Number(user.id))) {
    // Не отказ ради отказа: удалив, мы бы молча сняли владельца с карточки бизнеса вместе с
    // кабинетом и работниками. Человеку объясняем словами, что снять владение должен
    // персонал, — это делается звонком, как и подтверждение.
    return back(origin, "delete=owner");
  }

  await eraseUser(payload, pool, Number(user.id), "request", (m) => payload.logger.error(m));
  payload.logger.info(`аккаунт ${user.id} удалён по просьбе владельца аккаунта`);

  // Кука снимается вручную: пользователя, которому она принадлежала, больше нет, и без
  // этого браузер продолжал бы слать мёртвый токен до истечения.
  return clearSessionCookies(back(origin, "delete=ok"));
}
