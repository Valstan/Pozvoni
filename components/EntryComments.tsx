"use client";

import { useState } from "react";
import Link from "next/link";
import { HoneypotField, honeypotValue } from "@/components/Honeypot";
import { installId } from "@/lib/install-id";
import { ORG_KEY, phoneKey } from "@/lib/phone-key";
// ⚠️ Список номеров карточки — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`): правило «какие поля
// карточки являются номерами» было написано здесь своей копией фильтра и своей копией
// дедупа, — а правка признака в `lib/phone-key.ts` ничего не сказала бы этому месту.
import { entryPhones } from "@/lib/entry-phones";
import { HONEYPOT_FIELD } from "@/lib/request-input";
// Формы ответов — у владельца (`lib/comments.ts`), а не свои копии здесь: контракт
// «сервер ↔ браузер» должен иметь один текст. ⚠️ Импорт ТОЛЬКО типовой — модуль ходит
// в базу и в Payload, а в браузер ему нельзя.
//
// ⚠️ Своя копия формы комментария стояла здесь: `type Item = { id: number; phoneKey: string;
// text: string | null; at: string }` — ровно та же, что у владельца (`CommentItem`).
// Формы совпали — сегодня, — но совпали случайно: это два независимых текста, и
// TypeScript проверял ответ по КОПИИ, а не по той форме, которую сервер шлёт.
import type { CommentActionAnswer, CommentFeedAnswer, CommentItem } from "@/lib/comments";
// Чтение тела ответа и причина отказа — у владельца (`lib/answer.ts`): правило одно.
import { errorText, readAnswerBody } from "@/lib/answer";
import {
  checkText,
  cleanText,
  COMMENT_TEXT_MESSAGES,
  MAX_LEN,
  MIN_LEN,
} from "@/lib/comment-text";
import { sharedValue } from "@/lib/browser-store";

// Комментарии под номерами карточки — решение владельца 2026-09-10: «чтобы люди могли под
// ними оставить комменты: неправильный номер, трубку не берут, или молодцы — классно катают».
//
// Лента грузится КЛИЕНТОМ, по нажатию, а не рисуется сервером. Две причины: текст третьих
// лиц не должен попадать в серверный HTML (второй слой неиндексируемости — `/api/` закрыт в
// app/robots.ts), и список из сотен карточек не должен тащить за собой сотни лент.
//
// «Мои» комментарии браузер помнит у себя, чтобы показать «удалить мой» только на них. Это
// подсказка интерфейсу, а не право: сервер удаляет, только если совпал псевдоним устройства.

const LS_MINE = "taksi.myComments";
const MAX_MINE = 200;

/**
 * «Мои» комментарии — разделяемое значение, у ВЛАДЕЛЬЦА (`sharedValue`,
 * `lib/browser-store.ts`).
 *
 * ⚠️ Здесь была своя копия правила «значение в хранилище»: свой `try/catch` вокруг
 * `localStorage` и свой разбор. Поведение у них было одно, а правка одной копии ничего
 * не сказала бы остальным.
 */
const myComments = sharedValue<number[]>({
  key: LS_MINE,
  fallback: [],
  parse: (raw) => {
    try {
      const v: unknown = JSON.parse(raw ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : [];
    } catch {
      // Мусор в хранилище — это пустой список, а не падение отрисовки.
      return [];
    }
  },
  serialize: (ids) => JSON.stringify(ids),
});

/**
 * Запомнить свои комментарии. Потолок — на записи, как и был: список длиннее двухсот
 * в хранилище всё равно не помещался, а подсказка «удалить мой» за пределом не нужна.
 */
function rememberMine(ids: number[]): number[] {
  const kept = ids.slice(0, MAX_MINE);
  myComments.write(kept);
  return kept;
}

const when = (iso: string) =>
  new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });

export default function EntryComments({
  entryId,
  phones,
  count,
}: {
  entryId: number;
  /**
   * Поля карточки с номерами — как они записаны: и список выбора «о чём», и подпись
   * «о номере …». Форма та же, что у карточки (`entry.phones`), — чтобы правило «какие поля
   * являются номерами» бралось у владельца, а не собиралось заново здесь.
   */
  phones: { number: string }[];
  /** Сколько строк за кнопкой — серверный агрегат, по тем же правилам, что и лента. */
  count: number;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CommentItem[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mine, setMine] = useState<number[]>([]);
  const [said, setSaid] = useState<Record<number, string>>({});
  const [about, setAbout] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // Только настоящие номера и без повторов: «по договору» — не номер (lib/phone-key.ts), а
  // один номер, записанный в карточке дважды, дал бы два одинаковых пункта выбора.
  //
  // Признак «поле без цифр — не номер» и дедуп по ключу — общим правилом (`entryPhones`,
  // `lib/entry-phones.ts`): здесь стояла своя копия фильтра и своя копия дедупа, и гейт её не
  // видел — правка признака в `lib/phone-key.ts` ничего не сказала бы этому месту.
  // Поведение прежнее, один в один.
  const numbered = entryPhones(phones);
  const label = (key: string) => numbered.find((p) => p.key === key)?.phone ?? null;

  async function load(before: number | null) {
    setLoading(true);
    setLoadError(null);
    try {
      const qs = new URLSearchParams({ entryId: String(entryId) });
      if (before !== null) qs.set("before", String(before));
      const r = await fetch(`/api/comment?${qs.toString()}`);
      // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
      // ответа — формой владельца (`CommentFeedAnswer`, `lib/comments.ts`).
      const j = await readAnswerBody<CommentFeedAnswer>(r);
      if (!r.ok) {
        // Причина отказа — общим правилом (`errorText`): сервер ответил, и его слова
        // доходят до человека. Раньше тело читалось своей копией правила, а при ответе
        // без тела (`null`) следующая строка бросала `TypeError` — и ловил его ВНЕШНИЙ
        // `catch`, тот, что честно различает «связь оборвалась». То есть сервер ОТВЕТИЛ,
        // а человек читал «Нет связи».
        setLoadError(errorText(j) ?? "Не загрузилось.");
        return;
      }
      if (j === null) {
        setLoadError("Не загрузилось.");
        return;
      }
      setItems((prev) => (before === null ? (j.items ?? []) : [...prev, ...(j.items ?? [])]));
      setMore(Boolean(j.more));
      setMine(myComments.read());
    } catch {
      setLoadError("Нет связи.");
    } finally {
      setLoading(false);
    }
  }

  async function act(id: number, action: "report" | "remove") {
    try {
      const r = await fetch("/api/comment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, commentId: id, installId: installId() }),
      });
      const j = await readAnswerBody<CommentActionAnswer>(r);
      if (!r.ok) {
        setSaid((d) => ({ ...d, [id]: errorText(j) ?? "не получилось" }));
        return;
      }
      if (j === null) {
        setSaid((d) => ({ ...d, [id]: "не получилось" }));
        return;
      }
      if (action === "remove") {
        setMine(rememberMine(myComments.read().filter((x) => x !== id)));
        setItems((xs) => xs.filter((x) => x.id !== id));
        return;
      }
      setSaid((d) => ({
        ...d,
        [id]: j.hidden ? "жалоба принята — скрыт до проверки" : "жалоба принята",
      }));
    } catch {
      setSaid((d) => ({ ...d, [id]: "нет связи" }));
    }
  }

  async function send(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // ⚠️ Текст проверяется ТЕМ ЖЕ правилом и той же меркой, что на сервере
    // (`lib/comment-text.ts`).
    //
    // Раньше форма мерила длину атрибутом `minlength`, то есть в кодовых единицах UTF-16,
    // а сервер — в символах, как база (`char_length`). Пять эмодзи — это десять кодовых
    // единиц и пять символов: браузер такой текст пропускал, а сервер отвечал «слишком
    // коротко». Одно и то же правило было записано дважды — и разошлось ровно там, где
    // человек его проверяет.
    //
    // Слова отказа — тоже общие (`COMMENT_TEXT_MESSAGES`): их показывает и сервер, и
    // форма, и копия этих строк в двух местах разошлась бы при первой правке.
    const bad = checkText(cleanText(text));
    if (bad) {
      setMsg(COMMENT_TEXT_MESSAGES[bad]);
      return;
    }
    // Ловушка для ботов — значение из формы, под тем же именем, что читает сервер
    // (`HONEYPOT_FIELD`). Разметка поля — у владельца (`components/Honeypot.tsx`).
    const trap = honeypotValue(new FormData(e.currentTarget));
    setSending(true);
    setMsg(null);
    try {
      const r = await fetch("/api/comment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entryId, phone: about, text, installId: installId(), [HONEYPOT_FIELD]: trap }),
      });
      const j = await readAnswerBody<CommentActionAnswer>(r);
      if (!r.ok) {
        setMsg(errorText(j) ?? "Не получилось.");
        return;
      }
      if (j === null) {
        setMsg("Не получилось.");
        return;
      }
      if (typeof j.id === "number") {
        const id = j.id;
        setMine(rememberMine([id, ...myComments.read()]));
        setItems((xs) => [
          {
            id,
            phoneKey: about ? phoneKey(about) : ORG_KEY,
            // ⚠️ Тем же правилом, что и сервер (`lib/comment-text.ts`, единственный
            // экземпляр). Своя копия стояла здесь и расходилась с серверной: сервер
            // нормализует NFKC и вырезает символы нулевой ширины, копия — нет. Автор
            // видел в ленте текст, которого в базе нет, и после перезагрузки страницы
            // тот же самый комментарий выглядел иначе.
            text: cleanText(text),
            at: new Date().toISOString(),
          },
          ...xs,
        ]);
      }
      setText("");
    } catch {
      setMsg("Нет связи.");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="cmt">
      <button
        type="button"
        className="cmt-toggle"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && items.length === 0) void load(null);
        }}
      >
        {count > 0 ? `Комментарии (${count})` : "Оставить комментарий"} {open ? "▴" : "▾"}
      </button>

      {open && (
        <div className="cmt-body">
          {loading && items.length === 0 && <p className="share-meta">Загружаю…</p>}
          {loadError && <p className="rec-error">{loadError}</p>}

          {items.length > 0 && (
            <ul className="cmt-list">
              {items.map((c) =>
                c.text === null ? (
                  <li key={c.id} className="cmt-item cmt-hidden">
                    Комментарий скрыт до проверки
                  </li>
                ) : (
                  <li key={c.id} className="cmt-item">
                    {c.phoneKey && label(c.phoneKey) && (
                      <span className="cmt-badge">о номере {label(c.phoneKey)}</span>
                    )}
                    <p className="cmt-text">{c.text}</p>
                    <span className="cmt-meta">
                      {when(c.at)}
                      {" · "}
                      {mine.includes(c.id) ? (
                        <button type="button" className="cmt-act" onClick={() => void act(c.id, "remove")}>
                          удалить мой
                        </button>
                      ) : said[c.id] ? (
                        said[c.id]
                      ) : (
                        <button type="button" className="cmt-act" onClick={() => void act(c.id, "report")}>
                          пожаловаться
                        </button>
                      )}
                    </span>
                  </li>
                ),
              )}
            </ul>
          )}

          {more && (
            <button
              type="button"
              className="share-revoke"
              disabled={loading}
              onClick={() => void load(items[items.length - 1]?.id ?? null)}
            >
              показать ещё
            </button>
          )}

          <form className="cmt-form" onSubmit={send}>
            {numbered.length > 0 && (
              <label>
                О чём
                <select value={about} onChange={(e) => setAbout(e.target.value)}>
                  <option value="">об организации целиком</option>
                  {numbered.map((p) => (
                    <option key={p.key} value={p.phone}>
                      о номере {p.phone}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              required
              minLength={MIN_LEN}
              maxLength={MAX_LEN}
              rows={3}
              aria-label="Ваш комментарий"
              placeholder="Например: трубку берут сразу, приехали за 10 минут, цена как указана"
            />
            {/* honeypot: люди его не видят, боты заполняют — разметка у владельца */}
            <HoneypotField />
            <button type="submit" disabled={sending}>
              {sending ? "Публикую…" : "Опубликовать"}
            </button>
            {msg && <p className="suggest-error">{msg}</p>}
            <p className="cmt-rules">
              Комментарии публикуются сразу и заранее не проверяются: это мнения посетителей, а
              не наша оценка. Телефоны и ссылки в тексте не публикуем.{" "}
              <Link href="/pravila">Правила и как убрать комментарий</Link>
            </p>
          </form>
        </div>
      )}
    </div>
  );
}
