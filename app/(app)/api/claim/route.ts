import { NextResponse } from "next/server";
import { createClaim, marketReady } from "@/lib/market";
import { limited } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";

// «Это мой бизнес»: заявка от вошедшего посетителя на опубликованную запись.
// Подтверждает персонал звонком (см. lib/market-ddl.ts). Тело: { entryId }.

export const dynamic = "force-dynamic";
const bad = (m: string, status = 400) => NextResponse.json({ error: m }, { status });

export async function POST(request: Request) {
  let body: { entryId?: unknown };
  try { body = (await request.json()) as { entryId?: unknown }; } catch { return bad("Неверный запрос."); }
  const entryId = typeof body.entryId === "number" && Number.isInteger(body.entryId) ? body.entryId : NaN;
  if (!Number.isInteger(entryId)) return bad("Нужен entryId.");
  if (!(await marketReady())) return bad("Кабинеты пока недоступны.", 503);

  const { getPayload } = await import("payload");
  const { default: config } = await import("@payload-config");
  const payload = await getPayload({ config });
  const { user } = await payload.auth({ headers: request.headers });
  if (!user) return bad("Нужно войти.", 401);

  // Потолок: заявка подаётся сессией без роли, а сессия бесплатна и заводится автоматически.
  // Без него один человек оставлял заявку на каждую опубликованную карточку без владельца,
  // а персонал потом обязан по каждой позвонить. Ключ — человек, а не ресурс: заявок на
  // разные карточки может быть несколько, и это законно.
  if (limited(`claim:${Number(user.id)}`, 10)) {
    return bad("Слишком много заявок подряд — попробуйте позже.", 429);
  }

  // Карточка — теми же access-правилами, что и для всего мира: только опубликованная.
  // ⚠️ Раньше здесь стояла своя копия того же запроса (`payload.find` с `overrideAccess:
  // false`, `depth: 0`) — а модуль `lib/published-entry.ts` создан ровно для того, чтобы
  // копия была одна: правило «опубликовано» живёт в access-правиле коллекции, и вторая
  // его копия опаснее всего там, где её никто не видит.
  const entry = await publishedEntry(entryId);
  if (!entry) return bad("Номер не найден.", 404);
  if (entry.owner) return bad("У этой карточки уже есть владелец.", 409);

  const r = await createClaim(entryId, Number(user.id));
  return NextResponse.json({ ok: true, state: r });
}
