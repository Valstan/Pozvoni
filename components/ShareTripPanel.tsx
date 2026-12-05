"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ShareInfo } from "@/lib/track-share";
import type { ChatMessage } from "@/lib/track-chat";
import { MAX_CONTACT_PHONE, MAX_LABEL } from "@/lib/track-limits";
import { createPoller, type Poller } from "@/lib/client-poll";
import { CHAT_NO_REASON, CHAT_OFFLINE } from "@/lib/chat-answer";
// Отказ сервера — по ТИПУ, а не по разбору текста: сервер ответил и объяснил, чем это
// отличается от обрыва связи.
import { ServerRefusal } from "@/lib/track-client";
// Форма ответа `/api/track` и правила её чтения — у владельца (`lib/track-answer.ts`):
// браузер берёт форму ОТТУДА и читает поля ЕГО правилами, а не приводит их своими руками.
import { readMessages, readShare, readShares, type TrackAnswer } from "@/lib/track-answer";
import TripChat from "@/components/TripChat";

// Панель «поделиться поездкой» внутри записи (M0.A §5.2, §8.7: сильный дефолт, но не гейт).
//
// Ссылка с verifier'ом показывается один раз, при создании: дальше её знает только тот,
// кому её отправили. Список ниже — подпись, число просмотров, «отозвать»; самих ссылок в
// нём нет (M0.A §5.5: журнал просмотров постфактум, без данных о получателе).

/**
 * Запрос к своему API — тело ответа может ОТСУТСТВОВАТЬ.
 *
 * ⚠️ Раньше тип обещал тело всегда (`Promise<Record<string, unknown>>`), а на деле его могло
 * не быть: `await res.json()` возвращает `null` для JSON-литерала `null` и бросает на
 * не-JSON. То есть тип был ложью, и ложь всплывала в потребителе — обращением к полю
 * отсутствующего тела.
 *
 * ⚠️ ФОРМА ответа — у владельца (`TrackAnswer`, `lib/track-answer.ts`): роут собирает
 * ответ по этой форме, и браузер берёт её ОТТУДА.
 */
type Api = (body: Record<string, unknown>) => Promise<TrackAnswer | null>;

/**
 * Как часто перечитывается переписка, мс.
 *
 * ⚠️ Это ОТДЕЛЬНОЕ правило, а не копия опроса вида поездки (`components/TripView.tsx`):
 * опросов два, и они разные — один читает переписку, другой читает состояние поездки.
 * Тот же довод, что у `MAX_SEARCH_QUERY` и `MAX_ORG_QUERY` (`lib/form-limits.ts`): одинаковое
 * число у разных правил — не повод сливать их в одну константу.
 */
const CHAT_POLL_MS = 10_000;

export default function ShareTripPanel({
  api, tripId, writeToken, finished,
}: { api: Api; tripId: number; writeToken: string; finished: boolean }) {
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<{ path: string; label: string | null } | null>(null);
  const [shares, setShares] = useState<ShareInfo[]>([]);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [phone, setPhone] = useState("");
  const [phoneSaved, setPhoneSaved] = useState(false);
  /** Переключатель «показывать маршрут живьём» ждёт ответа сервера. */
  const [liveBusy, setLiveBusy] = useState(false);
  /** Значение «показ маршрута» уже известно: его прочитал сервер или задал человек. */
  const liveKnown = useRef(false);

  // Переписка (спринт 6): опрос раз в 10 с, пока панель на экране.
  const loadMessages = useCallback(async () => {
    try {
      const r = await api({ action: "messages", tripId, writeToken });
      // ⚠️ Переписка — по ПРАВИЛУ владельца (`readMessages`, `lib/track-answer.ts`).
      // Раньше здесь было приведение `r.messages as ChatMessage[]` — то есть КОПИЯ формы
      // вместо формы, и негодный ответ уронил бы разметку экрана (белый экран посреди
      // поездки). Теперь негодный ответ — пустая переписка, а лента не трогается.
      if (!r) return;
      setMessages(readMessages(r));
    } catch { /* нет связи — покажем, что есть */ }
  }, [api, tripId, writeToken]);

  // ⚠️ Один запрос за раз — общим правилом (`lib/client-poll.ts`): следующая итерация идёт
  // после предыдущей, а не поверх неё.
  //
  // Чем это было хуже. Ответы приходят не по порядку: медленный запрос, ушедший раньше,
  // может вернуться позже быстрого. Старый список тогда перезаписывал свежий — и только
  // что отправленное сообщение ИСЧЕЗАЛО с экрана пассажира до следующего опроса (до десяти
  // секунд тишины в ответ на отправленное сообщение).
  const poller = useRef<Poller | null>(null);

  useEffect(() => {
    // Опрос создаётся здесь, а не во время рендера: работа опроса читает состояние
    // компонента, и передавать такую работу куда-либо из тела рендера нельзя.
    const p = createPoller(loadMessages, CHAT_POLL_MS);
    poller.current = p;
    p.start();
    return () => {
      p.stop();
      poller.current = null;
    };
  }, [loadMessages]);

  async function savePhone() {
    try {
      await api({ action: "phone", tripId, writeToken, phone });
      setPhoneSaved(true);
    } catch { setNote("не удалось сохранить номер"); }
  }

  const refresh = useCallback(async (): Promise<ShareInfo[]> => {
    try {
      const r = await api({ action: "shares", tripId, writeToken });
      // ⚠️ Список ссылок — по ПРАВИЛУ владельца (`readShares`, `lib/track-answer.ts`).
      // Раньше здесь было приведение `r.shares as ShareInfo[]`: форма, которой в ответе
      // нет, и негодный ответ уронил бы разметку панели. Теперь негодный ответ — пустой
      // список, и показывается то, что есть.
      if (!r) return [];
      const list = readShares(r);
      setShares(list);
      // Значение «показ маршрута» обновляет только тот, кто его знает: сервер — при ПЕРВОМ
      // чтении, человек — переключателем. Иначе ответ сервера, прочитанный ДО переключения,
      // пришёл бы позже и затер бы намерение: человек выключил показ, а галочка снова включена.
      if (!liveKnown.current) {
        liveKnown.current = true;
        setLive(Boolean(r.live));
      }
      return list;
    } catch {
      // Список не обязателен: не пришёл — показываем, что есть. И ответа о ссылке тут нет.
      return [];
    }
  }, [api, tripId, writeToken]);

  // Первый запрос — следующим тиком: setState прямо в теле эффекта даёт каскадный рендер,
  // и правило линтера тут право по существу.
  useEffect(() => {
    const t = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(t);
  }, [refresh]);

  async function create() {
    setBusy(true); setNote(null);
    try {
      const r = await api({ action: "share", tripId, writeToken, label });
      // ⚠️ Ссылка — по ПРАВИЛУ владельца (`readShare`, `lib/track-answer.ts`).
      // Раньше здесь было приведение `r.share as ShareInfo`, и поле `path` читалось уже
      // без проверки: ответ без ссылки ронялся в `catch` СЛУЧАЙНО (обращением к полю
      // отсутствующего тела), а ответ со ссылкой без пути давал ссылку, которую нельзя
      // открыть. Теперь оба случая названы прямо.
      const s = readShare(r);
      if (!s) throw new Error("сервер не назвал ссылку");
      setFresh({ path: s.path, label: s.label });
      setLabel("");
      await refresh();
    } catch { setNote("не удалось создать ссылку"); }
    finally { setBusy(false); }
  }

  async function send() {
    if (!fresh) return;
    const url = `${window.location.origin}${fresh.path}`;
    const text = "Я еду. По этой ссылке видно, как идёт поездка; если я перестану отвечать — откроется маршрут.";
    try {
      if (navigator.share) { await navigator.share({ title: "Моя поездка", text, url }); return; }
    } catch { /* отменил — попробуем скопировать */ }
    try { await navigator.clipboard.writeText(url); setNote("ссылка скопирована"); }
    catch { setNote("скопируйте ссылку вручную"); }
  }

  async function revoke(id: number) {
    try {
      await api({ action: "revoke", tripId, writeToken, shareId: id });
      await refresh();
    } catch {
      // ⚠️ Ответ мог потеряться по дороге — а ссылка при этом отозвана. Поэтому спрашиваем
      // у сервера, что он думает о ссылке, и верим ЕМУ, а не своему отказу: состоянием
      // ссылки владеет сервер, и он же отзывает.
      //
      // ⚠️ Отзыв идемпотентен (`revokeShare`, `lib/track-share.ts`): отозвать уже отозванное
      // — успех, а не отказ. Повторный вызов (двойное нажатие) больше не показывает
      // «не удалось отозвать» на действии, которое удалось.
      const list = await refresh();
      if (!list.some((s) => s.id === id && s.revokedAt)) setNote("не удалось отозвать");
    }
  }

  async function toggleLive() {
    // ⚠️ Пока идёт запрос — переключатель заблокирован.
    //
    // Без этого два быстрых нажатия уходили двумя ОДИНАКОВЫМИ запросами: оба читали `live`
    // из одного и того же состояния, и оба слали одно и то же значение. Человек, который
    // ВЫКЛЮЧАЛ показ маршрута всем, у кого есть ссылка, оставался с включённым показом —
    // сервер получил «включить» дважды, а человек думал, что выключил.
    //
    // Это не «галочка для красоты»: показ маршрута живым — это ровно то, что человек НЕ
    // хочет раздавать, и намерение «выключить» обязано дойти.
    if (liveBusy) return;
    const next = !live;
    setLiveBusy(true);
    try {
      await api({ action: "live", tripId, writeToken, live: next });
      // Сервер подтвердил — теперь это значение и есть правда.
      liveKnown.current = true;
      setLive(next);
    } catch {
      setNote("не удалось переключить");
    } finally {
      setLiveBusy(false);
    }
  }

  return (
    <div className="share">
      <p className="share-title">Кому показать поездку</p>
      <p className="page-sub">
        Родителю, супругу, другу. Он увидит, что поездка идёт, а маршрут — только если вы
        включите показ или перестанете отвечать на напоминания. Ссылка работает и после
        поездки: пропажу замечают позже, чем она случается.
      </p>

      {!finished && (
        <div className="rec-row">
          <input
            className="share-input"
            placeholder="кому: маме, Ивану…"
            maxLength={MAX_LABEL}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button className="rec-btn" disabled={busy} onClick={() => void create()}>Сделать ссылку</button>
        </div>
      )}

      {fresh && (
        <div className="share-fresh">
          <p className="page-sub">
            Ссылка{fresh.label && <> для «{fresh.label}»</>} готова. Отправьте её сейчас — потом
            она здесь не покажется.
          </p>
          <code className="share-url">{typeof window !== "undefined" ? window.location.origin : ""}{fresh.path}</code>
          <div className="rec-row">
            <button className="rec-btn" onClick={() => void send()}>Отправить</button>
            <button className="rec-btn rec-stop" onClick={() => setFresh(null)}>Скрыть</button>
          </div>
        </div>
      )}

      {!finished && (
        <label className="share-live">
          {/* ⚠️ Пока идёт запрос — переключатель заблокирован: второе нажатие ушло бы
              тем же значением, что и первое (см. `toggleLive`). */}
          <input
            type="checkbox"
            checked={live}
            disabled={liveBusy}
            onChange={() => void toggleLive()}
          />
          Показывать маршрут живьём всем, у кого есть ссылка — только на эту поездку
        </label>
      )}

      {shares.length > 0 && (
        <ul className="share-list">
          {shares.map((s) => (
            <li key={s.id}>
              <span>{s.label ?? "без подписи"}</span>
              <span className="share-meta">
                {s.revokedAt ? "отозвана" : s.viewCount === 0 ? "не открывали" : `открывали ${s.viewCount} раз`}
                {s.boundToViewer && !s.revokedAt && " · у знакомого в приложении"}
              </span>
              {!s.revokedAt && (
                <button className="share-revoke" onClick={() => void revoke(s.id)}>отозвать</button>
              )}
            </li>
          ))}
        </ul>
      )}

      {shares.length > 0 && (
        <>
          <div className="share-phone">
            <p className="page-sub">
              Номер для связи на эту поездку — не обязательно. Увидят только те, у кого есть
              ссылка; исчезнет вместе с поездкой.
            </p>
            <div className="rec-row">
              <input
                className="share-input"
                inputMode="tel"
                placeholder="+7 912 000-00-00"
                maxLength={MAX_CONTACT_PHONE}
                value={phone}
                onChange={(e) => { setPhone(e.target.value); setPhoneSaved(false); }}
              />
              <button className="rec-btn" onClick={() => void savePhone()}>
                {phoneSaved ? "Сохранено" : "Сохранить"}
              </button>
            </div>
          </div>

          <TripChat
            me="passenger"
            messages={messages}
            onSend={async (text) => {
              try {
                await api({ action: "chat", tripId, writeToken, text });
                // ⚠️ Перечитывание — через тот же опрос, а не отдельным запросом: отдельный
                // запрос наложился бы на опрос, и поздний ответ опроса стёр бы только что
                // отправленное сообщение (опрос сам повторится после текущего запроса).
                poller.current?.reload();
                return null;
              } catch (e) {
                // ⚠️ Причина отказа — та, что назвал сервер.
                //
                // Раньше здесь стоял `catch { return false; }`, и слово отказа («Переписка
                // закрыта.», «Слишком много сообщений.») ВЫБРАСЫВАЛОСЬ: компонент писал
                // своими словами «не отправилось — попробуйте ещё раз» — и человек повторял
                // отправку, которая не могла удаться никогда.
                //
                // `ServerRefusal` — это сервер, который ОТВЕТИЛ и объяснил (слова из тела
                // уже вытащил `errorText`, `lib/answer.ts`). Всё остальное — обрыв связи:
                // ответа не было вовсе, и это другой совет.
                return e instanceof ServerRefusal
                  ? e.reason || CHAT_NO_REASON
                  : CHAT_OFFLINE;
              }
            }}
          />
        </>
      )}

      {note && <p className="page-sub">{note}</p>}
    </div>
  );
}
