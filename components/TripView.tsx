"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import type { ShareView } from "@/lib/track-share";
// Чтение тела ответа — у владельца (`lib/answer.ts`): правило одно на продукт, и своя
// копия `r.json()` стояла здесь.
import { readAnswerBody, errorText } from "@/lib/answer";
import { CHAT_NO_REASON, CHAT_OFFLINE, type ChatAnswer } from "@/lib/chat-answer";
// Причина отказа просмотра — у владельца (`lib/share-answer.ts`): сервер называет её
// человеческими словами, и браузер их показывает, а не подставляет свои.
import { SHARE_NO_REASON } from "@/lib/share-answer";
import { timeRu } from "@/lib/format";
import { createPoller, type Poller } from "@/lib/client-poll";
// ⚠️ Срок серверного автозакрытия — у владельца сроков (`lib/retention-limits.ts`): человек
// читает его на экране, и регламент закрывает поездку по тому же числу.
import { ABANDON_HOURS } from "@/lib/retention-limits";
import { hoursText } from "@/lib/plural";
import TripChat from "@/components/TripChat";

const MapView = dynamic(() => import("@/components/MapView"), {
  ssr: false,
  loading: () => <div className="map-holder map-loading">Карта загружается…</div>,
});

// Просмотр поездки доверенным контактом.
//
// Главное правило экрана (M0.A §5.5): молчащая точка НИКОГДА не показывается как «где он
// сейчас». Возраст последней точки — крупно; состояние — словами; оборванная поездка не
// выглядит завершённой.

// 10 с: страница теперь ещё и чат, ответ пассажира должен приходить без «обновите».
const POLL_MS = 10_000;

function age(s: number | null): string {
  if (s === null) return "точек ещё нет";
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  return `${Math.round(s / 360) / 10} ч назад`;
}

export default function TripView({ lookup }: { lookup: string }) {
  const [view, setView] = useState<ShareView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Открытие уже состоялось — дальше страница только опрашивает сервер. Опрос не должен
  // попасть в счётчик просмотров, который пассажир видит в своей панели.
  //
  // ⚠️ Отметка ставится ПО ОТВЕТУ, а не по отправке — и это правильно: открытие засчитывает
  // сервер, а сервер отвечает 200 только тогда, когда засчитал. Пока ответа нет, следующий
  // запрос должен уйти как ещё одно открытие, а не как опрос.
  //
  // ⚠️ Поэтому запросы страницы НЕ МОГУТ накладываться: иначе второй запрос, ушедший до
  // ответа первого, увидел бы `opened === false` и сервер засчитал бы одно открытие дважды
  // (пассажир видел бы «открывали 2 раз» от одного человека). Отсюда опрос через общий
  // примитив «один запрос за раз» (`lib/client-poll.ts`).
  const opened = useRef(false);

  const load = useCallback(async () => {
    // Verifier живёт во фрагменте и уходит только телом POST — не в адресе (M0.A §6.3).
    const verifier = window.location.hash.replace(/^#/, "") || null;
    const poll = opened.current;
    try {
      const res = await fetch(`/api/t/${encodeURIComponent(lookup)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ verifier, poll }),
      });
      const body = await readAnswerBody<ShareView>(res);
      if (!res.ok) {
        setError(errorText(body) ?? SHARE_NO_REASON);
        return;
      }
      // Открытие засчитано: отныне все запросы — опросы того же открытого документа.
      opened.current = true;
      // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
      // ответа — формой владельца (`ShareView`, `lib/track-share.ts`).
      //
      // Раньше тело читалось своей копией правила (`await res.json() as ShareView`), и при
      // ответе без тела (JSON-`null` разбирается без ошибки!) `setView(null)` оставлял
      // экран в состоянии «Загружается…» НАВСЕГДА: ни ошибки, ни повтора — то есть тишина
      // вместо ответа.
      //
      // Причина отказа — тоже по общему правилу (`errorText`, `lib/answer.ts`): сервер
      // назвал её ЧЕЛОВЕЧЕСКИМИ словами, и человек читает именно их. Раньше браузер слова
      // СВОИ: разбирал код ответа (410, 429, остальное) и подставлял свой текст, — а тело,
      // которое сервер отправлял, не читалось вовсе. То есть правило «почему отказали» жило
      // в браузере, а сервер держал вторую, мёртвую копию, и правка одной ничего не
      // говорила другой.
      if (body === null) {
        setError("Ответ сервера без данных — повторяем.");
        return;
      }
      setView(body);
      setError(null);
    } catch {
      setError("Нет связи. Повторим через минуту.");
    }
  }, [lookup]);

  // ⚠️ Один запрос за раз — общим правилом (`lib/client-poll.ts`): следующая итерация идёт
  // после предыдущей, а не поверх неё.
  //
  // Чем это было хуже. Ответы приходят не по порядку: медленный запрос, ушедший раньше,
  // может вернуться позже быстрого. Старый снимок тогда перезаписывал новый — и вид поездки
  // откатывался НАЗАД («поездка идёт» после «маршрут раскрыт»), а `setError(null)` от
  // позднего ответа стирал ошибку, которую показал более свежий запрос.
  const poller = useRef<Poller | null>(null);

  useEffect(() => {
    // Опрос создаётся здесь, а не во время рендера: работа опроса читает `opened` (ссылка),
    // и передавать такую работу куда-либо из тела рендера нельзя.
    const p = createPoller(load, POLL_MS);
    poller.current = p;
    // Первый запрос — следующим тиком (setState в теле эффекта — каскадный рендер).
    p.start();
    return () => {
      p.stop();
      poller.current = null;
    };
  }, [load]);

  if (error) return <p className="rec-error">{error}</p>;
  if (!view) return <p className="page-sub">Загружается…</p>;

  const last = view.track.length ? view.track[view.track.length - 1] : null;
  const started = timeRu(view.startedAt);

  const headline: Record<ShareView["status"], string> = {
    recording: "Поездка идёт",
    silent: "Тревога: данные не поступают",
    disclosed: "Маршрут раскрыт",
    finished: "Поездка завершена",
    abandoned: "Поездка оборвана",
  };

  return (
    <section className="rec">
      <p className={`rec-state ${view.status === "recording" ? "rec-live" : view.status === "finished" ? "" : "rec-broken"}`}>
        {headline[view.status]}
        {view.label && <> · {view.label}</>}
      </p>

      <p className="page-sub">
        Началась в {started}.{" "}
        {view.status === "finished" && <>Завершена в {timeRu(view.endedAt)} — человек нажал «завершить» сам.</>}
        {view.status === "recording" && <>Последняя точка: <b>{age(view.lastPointAgeS)}</b>.</>}
        {view.status === "silent" && (
          <>
            Последняя точка: <b>{age(view.lastPointAgeS)}</b>. Тревога с {timeRu(view.alarmAt)}. Если через
            несколько минут он не подтвердит, что всё в порядке, маршрут откроется здесь сам.
          </>
        )}
        {view.status === "disclosed" && (
          <>
            {view.finishReason === "idle"
              ? "Телефон долго не двигался, и на три напоминания никто не ответил."
              : view.finishReason === "abandoned"
                ? `Записи не было ${hoursText(ABANDON_HOURS)}, и поездка закрыта сервером.`
                : "Данные перестали поступать, подтверждения не было."}{" "}
            Маршрут открыт с {timeRu(view.disclosedAt)}. Последняя известная точка —{" "}
            <b>{age(view.lastPointAgeS)}</b>; это не «где он сейчас», а где телефон был в последний раз.
          </>
        )}
        {view.status === "abandoned" && <>Точек не было {hoursText(ABANDON_HOURS)}; сервер закрыл запись.</>}
        {view.allOkAt && <> Он сообщил «всё в порядке» в {timeRu(view.allOkAt)}.</>}
      </p>

      {view.trackVisible ? (
        view.trackExpired ? (
          <p className="rec-error">Подробный маршрут уже удалён по сроку хранения.</p>
        ) : (
          <>
            <MapView target={null} track={view.track} />
            <p className="page-sub">
              Точек: {view.track.length}. Красная метка — последняя известная точка
              {last && <> ({age(view.lastPointAgeS)})</>}.
            </p>
          </>
        )
      ) : (
        <p className="page-sub">
          Маршрут скрыт: поездка идёт штатно. Он откроется, если человек включит показ сам или
          перестанет отвечать. Точек записано: {view.pointCount}.
        </p>
      )}

      {view.boundToViewer && (
        <p className="page-sub">Эта поездка есть и в вашем списке «поездки знакомых».</p>
      )}

      <TripChat
        me="contact"
        messages={view.messages}
        disabled={view.chatClosed}
        phone={view.contactPhone}
        onSend={async (text) => {
          const verifier = window.location.hash.replace(/^#/, "") || null;
          try {
            const res = await fetch(`/api/t/${encodeURIComponent(lookup)}/chat`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({ verifier, text }),
            });
            // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а
            // формой ответа — формой владельца (`ChatAnswer`, `lib/chat-answer.ts`).
            //
            // Раньше тело не читалось ВОВСЕ: браузер смотрел только на `res.ok` и показывал
            // «не отправилось — попробуйте ещё раз» — на ЛЮБОЙ отказ. А сервер отвечал
            // конкретно: «Доступ к этой поездке отозван.», «Переписка закрыта.», «Слишком
            // много сообщений.» — и человек повторял отправку, которая не могла удаться
            // никогда (ссылку отозвали, поездку свернули, потолок исчерпан).
            const body = await readAnswerBody<ChatAnswer>(res);
            if (!res.ok) {
              return errorText(body) ?? CHAT_NO_REASON;
            }
            // ⚠️ Перечитывание — через тот же опрос, а не отдельным запросом: отдельный запрос
            // наложился бы на опрос, и поздний ответ опроса стёр бы только что отправленное
            // сообщение. Опрос сам повторится после текущего запроса.
            poller.current?.reload();
            return null;
          } catch {
            return CHAT_OFFLINE;
          }
        }}
      />
    </section>
  );
}
