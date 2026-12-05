"use client";

import { useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@/lib/track-chat";
import { MAX_TEXT } from "@/lib/track-limits";
import { CHAT_OFFLINE } from "@/lib/chat-answer";
import { phoneDigits, telHref } from "@/lib/phone-key";
import { timeRu } from "@/lib/format";

// Переписка на странице поездки — общий вид для пассажира и контакта (спринт 6).
//
// Не мессенджер: без истории между поездками, без вложений, без «прочитано». Список
// приходит снаружи (страница и так опрашивает сервер), здесь — только отправка и вид.

export default function TripChat({
  me,
  messages,
  onSend,
  disabled,
  phone,
}: {
  me: "passenger" | "contact";
  messages: ChatMessage[];
  /**
   * Отправить сообщение.
   *
   * ⚠️ Возвращает ПРИЧИНУ отказа, а не «да/нет». Прежде здесь ждал `boolean`, и компонент
   * писал свои слова: «не отправилось — попробуйте ещё раз». А сервер причину называл — и
   * называл по-разному на двух путях (у пассажира словами, у контакта машинным кодом), — и
   * оба раза человек получал один и тот же совет «повторите». Для «переписка закрыта» или
   * «ссылка отозвана» повтор бессмыслен, и совет врал.
   *
   * `null` — отправлено. Строка — причина, которую видит человек (слова сервера).
   */
  onSend: (text: string) => Promise<string | null>;
  disabled?: boolean;
  /** Номер для связи, если пассажир его оставил (виден только контакту). */
  phone?: string | null;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  // Ссылка «позвонить» — только у настоящего номера (правило владельца,
  // `lib/phone-key.ts`). Номер для связи пишет пассажир, и в базу он уходит цифрами,
  // но ссылку строит владелец правила, а не потребитель.
  const callHref = phone ? telHref(phone) : null;
  const smsDigits = phone ? phoneDigits(phone) : "";

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages.length]);

  async function send() {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setNote(null);
    // ⚠️ Отправка не должна оставлять поле заблокированным.
    //
    // `onSend` — чужой код, и обрыв связи в нём выглядит как ОТКЛОНЁННЫЙ промис (у
    // страницы поездки это её `fetch`, который бросает). Раньше исключение уходило из
    // `send` в никуда (вызывалась она через `void`): `setBusy(false)` не выполнялся, кнопка
    // «Отправить» оставалась заблокированной НАВСЕГДА, а человек не видел ни слова — ни
    // отправлено, ни не отправлено. Переписка становилась мёртвой до перезагрузки.
    //
    // Теперь отказ любого вида — это ответ: поле разблокировано (finally), причина названа.
    //
    // ⚠️ Причина — та, что назвал сервер, а не свои слова компонента. Раньше компонент
    // писал «не отправилось — попробуйте ещё раз» на ЛЮБОЙ отказ, — и это врало: при
    // закрытой переписке или отозванной ссылке повтор не помогает никогда.
    try {
      const reason = await onSend(t);
      setText(reason === null ? "" : text);
      setNote(reason);
    } catch {
      setNote(CHAT_OFFLINE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="chat">
      <p className="share-title">
        {me === "contact" ? "Написать ему" : "Сообщения от тех, у кого есть ссылка"}
      </p>

      {callHref && smsDigits && me === "contact" && (
        <div className="rec-row chat-phone">
          <a className="rec-btn" href={callHref}>Позвонить</a>
          <a className="rec-btn" href={`sms:${smsDigits}`}>SMS</a>
        </div>
      )}

      <div className="chat-list">
        {messages.length === 0 && <p className="page-sub">Пока пусто.</p>}
        {messages.map((m) => (
          <div key={m.seq} className={`chat-msg ${m.author === me ? "chat-mine" : ""}`}>
            <span className="chat-meta">
              {m.author === me ? "вы" : m.author === "passenger" ? "пассажир" : m.via ?? "контакт"} · {timeRu(m.at)}
            </span>
            <span className="chat-text">{m.text}</span>
          </div>
        ))}
        <div ref={bottom} />
      </div>

      {!disabled ? (
        <div className="rec-row">
          <input
            className="share-input"
            placeholder={me === "contact" ? "где ты? / выезжаю за тобой" : "уже подъезжаю"}
            maxLength={MAX_TEXT}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void send(); }}
          />
          <button className="rec-btn" disabled={busy || !text.trim()} onClick={() => void send()}>Отправить</button>
        </div>
      ) : (
        <p className="page-sub">Переписка закрыта: поездка свёрнута по сроку хранения.</p>
      )}
      {note && <p className="rec-error">{note}</p>}
    </div>
  );
}
