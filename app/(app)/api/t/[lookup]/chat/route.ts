import { NextResponse } from "next/server";
import { contactSend } from "@/lib/track-chat";
import { parseLookup, parseVerifier, shareLimitKey } from "@/lib/track-share";
import { readJsonBody } from "@/lib/request-input";
import { sessionUserId } from "@/lib/session";
import { limited } from "@/lib/rate-limit";
import { chatTextProblem } from "@/lib/track-limits";
import { chatRefusal, type ChatAnswer } from "@/lib/chat-answer";
import { refusal } from "@/lib/refusal";

// Сообщение от контакта на странице поездки (спринт 6). Право — то же, что на просмотр:
// verifier телом или привязанная сессия. Ответ — сообщения не возвращает: страница и так
// опрашивает /api/t/<lookup> и увидит своё вместе с чужими.

export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };

/**
 * Ответ — ФОРМОЙ владельца (`ChatAnswer`, `lib/chat-answer.ts`).
 *
 * ⚠️ Форма ответа — это договор сервера и браузера, и он один на эндпоинт: роут НАЗЫВАЕТ
 * форму владельца, а браузер берёт её ОТТУДА. Иначе ответ и форма разошлись бы, а
 * TypeScript проверял бы ответ по копии у потребителя, а не по той, которую сервер шлёт.
 *
 * ⚠️ Заголовки — те же, что были у каждого ответа этого эндпоинта: `no-store` (у контакта в
 * кэше не должно оставаться переписки) и `noindex, nofollow` (страница ссылки не в индексе).
 * Общий помощник ответа НЕ может их потерять: потерянный `no-store` — это личная переписка,
 * оставшаяся в кэше браузера.
 */
const answer = (a: ChatAnswer, status = 200): NextResponse =>
  NextResponse.json(a, { status, headers });

export async function POST(request: Request, ctx: { params: Promise<{ lookup: string }> }) {
  const { lookup: raw } = await ctx.params;
  const lookup = parseLookup(raw);
  // Отказ — по общему правилу (`chatRefusal`, `lib/chat-answer.ts`): причина одна на оба
  // пути переписки, и слова у неё человеческие.
  if (!lookup) {
    const reason = chatRefusal("not_found");
    return refusal(reason.text, reason.status, headers);
  }
  // Отдельное окно от просмотра: 20 сообщений в минуту на ссылку — больше человек не пишет.
  //
  // ⚠️ Ключ — по РАЗБИТЫМ байтам ссылки (`shareLimitKey`), а не по строке из адреса: у одной
  // ссылки шестнадцать адресов (base64url неоднозначен), и на каждый был свой счётчик —
  // потолок «20 сообщений в минуту на ссылку» держался в шестнадцать раз слабее обещанного.
  if (limited(shareLimitKey("chat", lookup), 20)) {
    const reason = chatRefusal("too_many");
    return refusal(reason.text, reason.status, headers);
  }

  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): здесь тела нет — это
  // отказ (400), потому что сообщение без текста отправить нельзя. Отличается от просмотра
  // поездки, где тела может не быть и это нормально.
  const body = await readJsonBody(request);
  if (!body) {
    const reason = chatRefusal("too_short");
    return refusal(reason.text, reason.status, headers);
  }
  const verifier = parseVerifier(body.verifier);
  const text = typeof body.text === "string" ? body.text : "";
  // Приёмка текста — общим правилом (`chatTextProblem`, `lib/track-limits.ts`), тем же, что
  // спрашивает и модуль переписки: правило было написано здесь и там отдельно, а правка
  // предела разъезжалась бы молча.
  const problem = chatTextProblem(text);
  if (problem) {
    const reason = chatRefusal(problem === "empty" ? "too_short" : "too_long");
    return refusal(reason.text, reason.status, headers);
  }

  // Вошедший знакомый — по сессии; гость — по ключу из фрагмента.
  const viewerUserId = await sessionUserId(request.headers);

  const r = await contactSend(lookup, verifier, viewerUserId, text);
  if (!r.ok) {
    // ⚠️ Причина — по общему правилу (`chatRefusal`, `lib/chat-answer.ts`): и слова, и код
    // ответа. Прежде здесь стоял свой разбор: коды ответа собирались в цепочку, а в теле
    // уходил МАШИННЫЙ код (`{ error: "closed" }`), который человек прочитать не мог, — и
    // браузер его не показывал вовсе. Теперь причина одна и на обоих пути переписки.
    const reason = chatRefusal(r.reason);
    return refusal(reason.text, reason.status, headers);
  }
  return answer({ ok: true, seq: r.seq });
}
