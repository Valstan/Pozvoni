import { NextResponse } from "next/server";
import { parseLookup, parseVerifier, resolveShare, shareLimitKey, type ShareView } from "@/lib/track-share";
import { readJsonBody } from "@/lib/request-input";
import { sessionUserId } from "@/lib/session";
import { limited } from "@/lib/rate-limit";

// Данные поездки для страницы просмотра по ссылке. POST, не GET: verifier приходит телом,
// а не в адресе — адрес попадает в логи, тело нет (M0.A §6.3).
//
// Ответ — no-store: у контакта в кэше не должно оставаться координат после закрытия
// вкладки. Ошибки одинаково скупые: «нет такой поездки» и «неверный ключ» неразличимы
// снаружи, чтобы lookup нельзя было проверять перебором.

export const dynamic = "force-dynamic";

// Рейт-лимит по lookup (lib/rate-limit.ts): превью-боты и перебор verifier'а. Окно — на
// ссылку, не на клиента: адресов посетителей у приложения нет намеренно.
const MAX_PER_WINDOW = 30;

const headers = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

export async function POST(request: Request, ctx: { params: Promise<{ lookup: string }> }) {
  const { lookup: raw } = await ctx.params;
  const lookup = parseLookup(raw);
  if (!lookup) return NextResponse.json({ error: "not_found" }, { status: 404, headers });
  // ⚠️ Ключ потолка — по РАЗБИТЫМ байтам ссылки (`shareLimitKey`), а не по строке из адреса.
  // Пока здесь стояло `view:${raw}`, у одной ссылки было шестнадцать адресов (base64url
  // неоднозначен: 22 символа кодируют 16 байт, и последние 4 бита последнего символа не
  // используются) — и шестнадцать отдельных счётчиков. Потолок «30 просмотров в минуту на
  // ссылку» держался в шестнадцать раз слабее обещанного.
  if (limited(shareLimitKey("view", lookup), MAX_PER_WINDOW)) {
    return NextResponse.json({ error: "too_many" }, { status: 429, headers });
  }

  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`).
  //
  // ⚠️ Здесь тела может не быть — и это НЕ отказ: страницу поездки открывает и вошедший
  // знакомый без ключа (ключ лежит во фрагменте и не переживает перезагрузку). Поэтому
  // «тела нет» — это «вошедший без ключа», а не ошибка.
  const body = await readJsonBody(request);
  let verifier: string | null = null;
  let poll = false;
  if (body) {
    verifier = parseVerifier(body.verifier);
    // Метка опроса: страница перечитывает тот же открытый документ (чат, живой трек).
    // Только явное `true` — всё прочее (старый клиент, мусор в теле) считается обычным
    // открытием: правило по умолчанию — «считать», чтобы счётчик не потерял открытия.
    poll = body.poll === true;
  }

  // Вошедший знакомый — по сессии; гость — по ключу из фрагмента.
  const viewerUserId = await sessionUserId(request.headers);

  const r = await resolveShare(lookup, verifier, viewerUserId, new Date(), poll);
  if (!r.ok) {
    const status = r.reason === "revoked" ? 410 : 404;
    return NextResponse.json({ error: r.reason === "revoked" ? "revoked" : "not_found" }, { status, headers });
  }
  // ⚠️ Форма ответа — у владельца (`ShareView`, `lib/track-share.ts`), и роут НАЗЫВАЕТ её:
  // иначе ответ и форма разошлись бы, а TypeScript проверил бы ответ по копии у
  // потребителя, а не по той, которую сервер шлёт на самом деле.
  const answer: ShareView = r.view;
  return NextResponse.json(answer, { headers });
}
