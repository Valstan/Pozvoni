import { NextResponse } from "next/server";
import { createRequest, marketReady } from "@/lib/market";
import { limited } from "@/lib/rate-limit";
import { publishedEntry } from "@/lib/published-entry";
import { idOf, honeypotFilled, textOf } from "@/lib/request-input";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";

// Вызов из приложения с адресом (спринт 8, п.3): «звонит и сразу свой адрес вводил».
// Тело: { entryId, address, lat?, lng?, phone, note? }. Входа не требует — клиент бизнеса
// не обязан иметь аккаунт; если вошёл, вызов привязывается к нему.
//
// Телефон и адрес клиента — персональные данные, которые он сам отдаёт бизнесу, чтобы тот
// перезвонил. Живут 30 суток (регламент). Тексты согласия — спринт 7.

export const dynamic = "force-dynamic";
const bad = (m: string, status = 400) => NextResponse.json({ error: m }, { status });
const num = (v: unknown, min: number, max: number) => (typeof v === "number" && v >= min && v <= max ? v : null);

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try { body = (await request.json()) as Record<string, unknown>; } catch { return bad("Неверный запрос."); }
  // Honeypot: поле, которое человек не видит. Правило одно на продукт — `honeypotFilled`
  // (`lib/request-input.ts`); здесь оно было второй копией.
  if (honeypotFilled(body.website)) return NextResponse.json({ ok: true });

  const entryId = idOf(body.entryId);
  // ⚠️ Границы полей — общими правилами (`lib/form-limits.ts`): те же числа стоят в форме
  // вызова, и правило обязано быть одно.
  const address = textOf(body.address, MAX_ADDRESS);
  const phone = textOf(body.phone, MAX_PHONE);
  const note = textOf(body.note, MAX_NOTE);
  const lat = num(body.lat, 56.4, 56.6);
  const lng = num(body.lng, 50.5, 50.9);
  if (entryId === null) return bad("Нужен entryId.");
  if (address.length < 3) return bad("Нужен адрес.");
  if (!/\d{6,}/.test(phone.replace(/\D/g, ""))) return bad("Нужен телефон для обратного звонка.");
  if (limited(`order:${entryId}`, 20)) return bad("Слишком много вызовов подряд — позвоните по номеру.", 429);
  if (!(await marketReady())) return bad("Вызовы пока недоступны.", 503);

  // Опубликованность — теми же access-правилами, что и для всего мира. Своя копия этого
  // запроса здесь была третьей копией одного и того же чтения; модуль `lib/published-entry.ts`
  // существует ровно для того, чтобы копия была одна.
  const entry = await publishedEntry(entryId);
  if (!entry) return bad("Номер не найден.", 404);
  // Вызов имеет смысл только туда, где его увидят: у карточки должен быть владелец.
  if (!entry.owner) return bad("Этот бизнес пока не принимает вызовы из приложения — позвоните.", 409);

  let customerUserId: number | null = null;
  try {
    const { getPayload } = await import("payload");
    const { default: config } = await import("@payload-config");
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: request.headers });
    if (user) customerUserId = Number(user.id);
  } catch { /* гость */ }

  const id = await createRequest({ entryId, customerUserId, address, lat, lng, phone, note });
  return NextResponse.json({ ok: true, id });
}
