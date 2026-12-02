import { NextResponse } from "next/server";
import { contactSend } from "@/lib/track-chat";
import { parseLookup, parseVerifier, shareLimitKey } from "@/lib/track-share";
import { sessionUserId } from "@/lib/session";
import { limited } from "@/lib/rate-limit";
import { chatTextProblem, MAX_TEXT } from "@/lib/track-limits";

// Сообщение от контакта на странице поездки (спринт 6). Право — то же, что на просмотр:
// verifier телом или привязанная сессия. Ответ — сообщения не возвращает: страница и так
// опрашивает /api/t/<lookup> и увидит своё вместе с чужими.

export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };

export async function POST(request: Request, ctx: { params: Promise<{ lookup: string }> }) {
  const { lookup: raw } = await ctx.params;
  const lookup = parseLookup(raw);
  if (!lookup) return NextResponse.json({ error: "not_found" }, { status: 404, headers });
  // Отдельное окно от просмотра: 20 сообщений в минуту на ссылку — больше человек не пишет.
  //
  // ⚠️ Ключ — по РАЗБИТЫМ байтам ссылки (`shareLimitKey`), а не по строке из адреса: у одной
  // ссылки шестнадцать адресов (base64url неоднозначен), и на каждый был свой счётчик —
  // потолок «20 сообщений в минуту на ссылку» держался в шестнадцать раз слабее обещанного.
  if (limited(shareLimitKey("chat", lookup), 20)) return NextResponse.json({ error: "too_many" }, { status: 429, headers });

  let verifier: string | null = null;
  let text = "";
  try {
    const body = (await request.json()) as { verifier?: unknown; text?: unknown };
    verifier = parseVerifier(body.verifier);
    if (typeof body.text === "string") text = body.text;
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400, headers });
  }
  // Приёмка текста — общим правилом (`lib/track-limits.ts`), тем же, что спрашивает и
  // модуль переписки: правило было написано здесь и там отдельно, а правка предела
  // разъезжалась бы молча.
  if (chatTextProblem(text)) {
    return NextResponse.json({ error: "bad_text", max: MAX_TEXT }, { status: 400, headers });
  }

  // Вошедший знакомый — по сессии; гость — по ключу из фрагмента.
  const viewerUserId = await sessionUserId(request.headers);

  const r = await contactSend(lookup, verifier, viewerUserId, text);
  if (!r.ok) {
    // Причины текста («нет сообщения» и «слишком длинное») отвечают 400 — тем же кодом, что
    // и предварительная проверка выше; различать их в ответе незачем, а причина приходит
    // честной из модуля.
    const status = r.reason === "revoked" ? 410
      : r.reason === "closed" ? 409
      : r.reason === "too_many" ? 429
      : r.reason === "too_long" || r.reason === "too_short" ? 400
      : 404;
    return NextResponse.json({ error: r.reason }, { status, headers });
  }
  return NextResponse.json({ ok: true, seq: r.seq }, { headers });
}
