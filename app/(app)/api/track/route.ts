import { NextResponse } from "next/server";
import { checkRecordingGate, recordingEnabled } from "@/lib/track-gate";
import { finishTrip, ingestPoints, startTrip } from "@/lib/track-trips";
import { allOk, createShare, listShares, revokeShare, setLive } from "@/lib/track-share";
import { passengerMessages, passengerSend, setContactPhone } from "@/lib/track-chat";
import { chatTextProblem, MAX_BATCH, pointAccepted } from "@/lib/track-limits";
import { chatRefusal } from "@/lib/chat-answer";
import { trackRefusal, type TrackAnswer } from "@/lib/track-answer";
import { idOf, installIdOf, readJsonBody } from "@/lib/request-input";
import type { TrackPoint } from "@/lib/track-crypto";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя.
import { BAD_REQUEST, UNKNOWN_ACTION } from "@/lib/refusal-reasons";

// Запись поездки — один эндпоинт на все действия, а не маршрут на каждое.
//
// ⚠️ ЗАКРЫТ ПО УМОЛЧАНИЮ. Стенд открыт наружу (решение владельца 2026-08-29), и открытый
// эндпоинт записи означал бы, что поездку может записать посторонний — то есть чужие
// персональные данные, то есть ЭТАП B, в который проект не входил (M0.A §8.0). Гейт в
// lib/track-gate.ts держится на двух вещах, и токена среди них нет: мастер-выключатель
// TRACK_RECORDING=on и роль superadmin у вошедшего. Выключенная запись отвечает 404 —
// «такого адреса нет» не сообщает постороннему, что здесь что-то есть; а вошедший без
// роли (посетитель завёл себе аккаунт через единый вход) получает 401, тот же, что гость.
//
// Тело: { action: "start" | "points" | "finish" | "share" | "shares" | "revoke" | "live"
//                | "ok" | "chat" | "messages" | "phone", ... }
//
// Действия спринтов 4 и 6 (share/shares/revoke/live/ok, chat/messages/phone) авторизуются
// тем же writeToken поездки: делиться поездкой, гасить тревогу и писать в чат может только
// тот, кто её пишет.

export const dynamic = "force-dynamic";

/**
 * Ответ — ФОРМОЙ владельца (`TrackAnswer`, `lib/track-answer.ts`).
 *
 * ⚠️ Это единственное место, где тело ответа кладётся в JSON, и раньше его не было
 * вовсе: тела собирались прямо в роуте (`NextResponse.json({ ok: true, … })`), а
 * `json()` принимает `any` — то есть TypeScript эти тела НЕ проверял. Форма ответа
 * жила тогда только в браузере, по копии: `Number(r.tripId)`, `String(r.writeToken)`,
 * `r.shares as ShareInfo[]`. То есть TypeScript проверял ответ по копии формы, а не по
 * той, которую сервер шлёт на самом деле, — ровно тот класс, что закрыт гейтом
 * `check:brain` §5.45 для остальных одиннадцати контрактов.
 *
 * Теперь каждое тело — значение типа `TrackAnswer`, и TypeScript проверяет его против
 * формы, которую читает браузер: сервер не может перестать слать поле или поменять его
 * тип, не сломав сборку.
 */
const answer = (a: TrackAnswer, status = 200): NextResponse => NextResponse.json(a, { status });

/**
 * Отказ — телом по общему правилу (`refusal`, `lib/refusal.ts`).
 *
 * ⚠️ Форма отказа — одна на продукт (`RefusalAnswer`, `lib/answer.ts`): поле `error` одно, и
 * сервер кладёт его по форме владельца. Здесь стояла своя копия тела (`answer({ error: … })`),
 * а `NextResponse.json()` принимает `any` — то есть TypeScript тело отказа не проверял вовсе.
 */
const bad = (message: string, status = 400): NextResponse => refusal(message, status);

/**
 * Поездки нет — по общему правилу (`trackRefusal`, `lib/track-answer.ts`).
 *
 * ⚠️ Правило «поездки нет» было написано в этом роуте ВОСЕМЬ РАЗ: точки, закрытие, выдача
 * ссылки, список ссылок, живой показ, «всё в порядке», сообщения, номер для связи. Слова и
 * код были прежние и остались прежними — изменилось одно: правило написано ОДИН раз, а не
 * девять, и потому правка кода ответа или формулировки больше не разъезжается между
 * действиями одного эндпоинта.
 */
const tripNotFound = (): NextResponse => {
  const r = trackRefusal("trip_not_found");
  return refusalOf(r);
};

/**
 * Разбор одной точки пачки.
 *
 * ⚠️ Проверка — ОБЩЕЕ правило (`pointAccepted`, `lib/track-limits.ts`), а не свой разбор по
 * числам. Диапазоны не украшение: значение вне их ломает упаковку в 19 байт молча, а «молча»
 * здесь означает нечитаемую точку через месяц.
 *
 * И правило одно на сервер и клиента — потому что сервер отклоняет ПАЧКУ целиком, если плоха
 * хотя бы одна точка в ней. Свой разбор у клиента означал бы, что он отправит то, что сервер
 * отвергнет, и поездка встанет намертво: плохая точка остаётся в очереди, а отказ 4xx
 * клиент считает постоянным. Разбор — `lib/track-limits.ts`, `POINT_LIMITS`.
 */
function parsePoint(raw: unknown): TrackPoint | null {
  if (!pointAccepted(raw)) return null;
  const p = raw as Record<string, number>;
  return {
    tMs: p.tMs,
    latE7: p.latE7,
    lngE7: p.lngE7,
    accDm: p.accDm,
    spdCms: p.spdCms,
    flags: p.flags,
    stopS: p.stopS,
  };
}

export async function POST(request: Request) {
  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.action` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);

  const action = body.action;

  // Сессия требуется только на СТАРТЕ поездки. Дальше поездка живёт своим токеном записи,
  // и это не небрежность, а требование сценария: поездка длится часами, сессия может
  // истечь по дороге, и тогда точки уже начатой поездки некуда было бы девать.
  if (action === "start") {
    const gate = await checkRecordingGate(request);
    if (!gate.ok) {
      return gate.status === 404
        ? new NextResponse("Not Found", { status: 404 })
        : bad("Нужно войти в приложение.", 401);
    }
  } else if (!recordingEnabled()) {
    // Выключенная запись невидима целиком, а не только для старта.
    //
    // ⚠️ Выключатель берётся у ВЛАДЕЛЬЦА (`recordingEnabled`, `lib/track-gate.ts`), а не
    // читается здесь своей строкой: правило «открыт ли этап записи» было написано в
    // четырёх местах, и правка одной копии ничего не сказала бы остальным.
    return new NextResponse("Not Found", { status: 404 });
  }

  if (action === "start") {
    // install_id порождается клиентом и живёт локально (M0.A §6.2.2). Сюда приезжает
    // только он сам, а в базу уходит его HMAC — дамп не отвечает «какое устройство».
    const installId = installIdOf(body.installId);
    if (installId === null) return bad("Неверный installId.");
    const trip = await startTrip(installId);
    return answer({
      tripId: trip.tripId,
      writeToken: trip.writeToken,
      day: trip.day,
      startedAt: trip.startedAt,
    });
  }

  const tripId = idOf(body.tripId);
  const writeToken = typeof body.writeToken === "string" ? body.writeToken : "";
  if (tripId === null || !writeToken) return bad("Нужны tripId и writeToken.");

  if (action === "points") {
    const raw = Array.isArray(body.points) ? body.points : null;
    if (!raw) return bad("Нужен массив points.");
    if (raw.length > MAX_BATCH) return bad(`Не больше ${MAX_BATCH} точек за раз.`, 413);

    const points: { seq: number; point: TrackPoint }[] = [];
    for (const item of raw) {
      const rec = item as Record<string, unknown>;
      // Порядковый номер точки — целое `integer` в базе (`track.point.seq`), и диапазон
      // int4 тут обязателен: значение вне него база не примет («целое вне диапазона»), а
      // исключение ушло бы наружу пятисоткой. Остальные числа точки того же пакета
      // ограничены выше — `parsePoint`.
      const seq = idOf(rec?.seq);
      const point = parsePoint(rec?.point);
      if (seq === null || seq < 0 || !point) return bad("Неверная точка в пачке.");
      points.push({ seq, point });
    }

    const result = await ingestPoints(tripId, writeToken, points);
    if (!result.ok) {
      if (result.reason === "closed") return bad("Поездка уже закрыта.", 409);
      if (result.reason === "too_many") return bad(`Не больше ${MAX_BATCH} точек за раз.`, 413);
      if (result.reason === "bad_seq") return bad("Неверная точка в пачке.");
      return tripNotFound();
    }
    return answer({ ok: true, accepted: result.accepted, total: result.total });
  }

  if (action === "finish") {
    // «idle» присылает клиент, когда завершил поездку сам — после неподвижности и трёх
    // неотвеченных напоминаний. Это не то же самое, что нажатая человеком кнопка.
    const reason = body.reason === "idle" ? "idle" : "user";
    const done = await finishTrip(tripId, writeToken, reason);
    return done.ok ? answer({ ok: true }) : tripNotFound();
  }

  if (action === "share") {
    const label = typeof body.label === "string" ? body.label : null;
    const r = await createShare(tripId, writeToken, label);
    return r.ok ? answer({ ok: true, share: r.share }) : tripNotFound();
  }

  if (action === "shares") {
    const r = await listShares(tripId, writeToken);
    if (!r) return tripNotFound();
    return answer({ ok: true, shares: r.shares, live: r.live });
  }

  if (action === "revoke") {
    const shareId = idOf(body.shareId);
    if (shareId === null) return bad("Нужен shareId.");
    const done = await revokeShare(tripId, writeToken, shareId);
    return done ? answer({ ok: true }) : bad("Ссылка не найдена.", 404);
  }

  if (action === "live") {
    const done = await setLive(tripId, writeToken, body.live === true);
    return done ? answer({ ok: true }) : tripNotFound();
  }

  if (action === "ok") {
    const done = await allOk(tripId, writeToken);
    return done ? answer({ ok: true }) : tripNotFound();
  }

  // Чат (спринт 6): пассажир пишет и читает с экрана записи.
  if (action === "chat") {
    const text = typeof body.text === "string" ? body.text : "";
    // Приёмка текста — общим правилом (`lib/track-limits.ts`), тем же, что спрашивает и
    // модуль переписки: правило было написано здесь и там отдельно, а правка предела
    // разъезжалась бы молча.
    const problem = chatTextProblem(text);
    if (problem) {
      const reason = chatRefusal(problem === "empty" ? "too_short" : "too_long");
      return refusalOf(reason);
    }
    const r = await passengerSend(tripId, writeToken, text);
    if (!r.ok) {
      // ⚠️ Причина — по общему правилу (`chatRefusal`, `lib/chat-answer.ts`): слова и код
      // ответа. Прежде здесь стоял свой разбор причин по четырём строкам, а у контакта (роут
      // `/api/t/<lookup>/chat`) — другой, с машинными кодами. Одно правило с одними словами
      // на оба пути переписки — иначе правка в одном месте разъезжалась бы с другим молча.
      const reason = chatRefusal(r.reason);
      return refusalOf(reason);
    }
    return answer({ ok: true, seq: r.seq });
  }

  if (action === "messages") {
    const messages = await passengerMessages(tripId, writeToken);
    return messages ? answer({ ok: true, messages }) : tripNotFound();
  }

  if (action === "phone") {
    const phone = typeof body.phone === "string" ? body.phone : "";
    const done = await setContactPhone(tripId, writeToken, phone);
    return done ? answer({ ok: true }) : tripNotFound();
  }

  return refusalOf(UNKNOWN_ACTION);
}
