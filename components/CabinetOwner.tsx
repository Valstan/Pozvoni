"use client";

import { useState } from "react";
import type { Entry } from "@/payload-types";
import type { PriceRow, RequestRow } from "@/lib/market";
import type { RatingStats } from "@/lib/ratings";
import type { CabinetAnswer } from "@/lib/cabinet-answer";
import CabinetWorkers from "@/components/CabinetWorkers";
import { telHref } from "@/lib/phone-key";
import { dateTimeRu } from "@/lib/format";
import { postJson } from "@/lib/client-post";
import {
  MAX_ADDRESS,
  MAX_DESCRIPTION,
  MAX_HOURS,
  MAX_PRICE_LABEL,
  MAX_PRICE_VALUE,
  MAX_PRICES,
} from "@/lib/form-limits";
// ⚠️ Срок жизни вызова — у владельца сроков (`lib/retention-limits.ts`): его называет человек
// в кабинете, и регламент удаляет строку по тому же числу.
import { REQUEST_RETENTION_DAYS } from "@/lib/retention-limits";
import { daysText } from "@/lib/plural";

// Кабинет владельца: карточка (описание, адрес, часы, цены) и вызовы с адресом.
//
// Название, телефоны и категорию владелец не правит — это то, что персонал проверял
// звонком; их меняют через персонал. Всё остальное — его.
//
// ⚠️ Строка цены (`PriceRow`) — у владельца (`lib/market.ts`), а не своя копия здесь: форма
// ответа кабинета (`lib/cabinet-answer.ts`) берёт её ОТТУДА же, и потому все три видят одно.

function CardForm({ entry, rating }: { entry: Entry; rating?: RatingStats }) {
  const [description, setDescription] = useState(entry.description ?? "");
  const [address, setAddress] = useState(entry.address ?? "");
  const [hours, setHours] = useState(entry.hours ?? "");
  const [prices, setPrices] = useState<PriceRow[]>(
    (entry.prices ?? []).map((p) => ({ label: p.label, value: p.value })),
  );
  const [state, setState] = useState<"idle" | "busy" | "saved" | "error">("idle");
  /**
   * Что сервер сказал о сохранении. Отдельное поле, а не вывод из `state`: сохранение может
   * быть и «сохранилось, но часть цен отброшена» — это не отказ.
   */
  const [note, setNote] = useState<string | null>(null);

  async function save() {
    setState("busy");
    setNote(null);
    // ⚠️ Сеть, разбор тела и причина отказа — общим правилом (`postJson`,
    // `lib/client-post.ts`): сеть ловится, тело читается, отказ называется словами сервера.
    //
    // ⚠️ ФОРМА успеха — у владельца (`CabinetAnswer`, `lib/cabinet-answer.ts`), и она названа
    // ЗДЕСЬ, в вызове: `postJson<CabinetAnswer>`. Прежде здесь стояла своя копия формы
    // (`r.body as { prices?: PriceRow[]; dropped?: number; incomplete?: number }`) — приведение,
    // по которому TypeScript проверял ответ по КОПИИ, а не по той форме, что сервер шлёт.
    const r = await postJson<CabinetAnswer>(
      "/api/cabinet",
      { action: "card", id: entry.id, description, address, hours, prices },
      {
        notOk: "Не сохранилось — попробуйте ещё раз.",
        offline: "Нет связи — карточка не сохранена. Попробуйте ещё раз.",
      },
    );
    if (!r.ok) {
      setNote(r.error);
      setState("error");
      return;
    }
    const j = r.body;
    // ⚠️ Список цен приводится к ответу сервера: сервер — источник правды о том, что
    // сохранилось, а строка без заполненной части ценой не является и в базе её нет.
    // Оставить её в форме значило бы показать владельцу цену, которой не существует.
    if (Array.isArray(j.prices)) setPrices(j.prices);
    if (j.incomplete) {
      setNote("Часть цен не сохранилась: у цены нужны и название, и значение.");
    } else if (j.dropped) {
      setNote(`Часть цен не сохранилась: у карточки помещается не больше ${MAX_PRICES} цен.`);
    }
    setState("saved");
  }

  return (
    <div className="cab-card">
      <h3>{entry.name}</h3>
      <p className="share-meta">{(entry.phones ?? []).map((p) => p.number).join(", ")} · название и телефоны меняет персонал</p>
      <div className="suggest-form">
        <label>
          Описание (что делаете, куда ездите)
          <textarea className="cab-textarea" maxLength={MAX_DESCRIPTION} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label>
          Адрес
          <input maxLength={MAX_ADDRESS} placeholder="ул. Ленина, 31" value={address} onChange={(e) => setAddress(e.target.value)} />
        </label>
        <label>
          Часы работы
          <input maxLength={MAX_HOURS} placeholder="круглосуточно / 8:00–20:00" value={hours} onChange={(e) => setHours(e.target.value)} />
        </label>
        <div>
          <span className="share-meta">Цены (справочные, не оферта)</span>
          {prices.map((p, i) => (
            <div key={i} className="rec-row cab-price">
              <input maxLength={MAX_PRICE_LABEL} placeholder="по городу" value={p.label}
                onChange={(e) => setPrices(prices.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
              <input maxLength={MAX_PRICE_VALUE} placeholder="от 100 ₽" value={p.value}
                onChange={(e) => setPrices(prices.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              <button className="share-revoke" type="button" onClick={() => setPrices(prices.filter((_, j) => j !== i))}>убрать</button>
            </div>
          ))}
          {/* ⚠️ Потолок цен — общий (`MAX_PRICES`, `lib/form-limits.ts`): сервер обрезает список
              по тому же числу. Пока число стояло здесь отдельно, снижение потолка приводило бы
              к тихой потере цен — форма показывала бы «сохранено», а пропало бы всё сверх. */}
          {prices.length < MAX_PRICES && (
            <button className="share-revoke" type="button" onClick={() => setPrices([...prices, { label: "", value: "" }])}>+ добавить цену</button>
          )}
        </div>
        <button type="button" disabled={state === "busy"} onClick={() => void save()}>
          {state === "busy" ? "Сохраняю…" : state === "saved" ? "Сохранено" : "Сохранить"}
        </button>
        {state === "error" && <p className="suggest-error">{note ?? "Не сохранилось — попробуйте ещё раз."}</p>}
        {state === "saved" && note && <p className="share-meta">{note}</p>}
      </div>
      <CabinetWorkers entryId={entry.id} workers={rating?.workers ?? []} avg={rating?.avg ?? 0} count={rating?.count ?? 0} />
    </div>
  );
}

export default function CabinetOwner({ entries, requests, ratings }: { entries: Entry[]; requests: RequestRow[]; ratings?: Map<number, RatingStats> }) {
  const [rows, setRows] = useState(requests);
  /**
   * Ответ на отметку о вызове. Отдельное поле, а не вывод из `rows`: отметка может и не
   * поставить (вызов не найден, связь оборвалась) — и это надо сказать, а не промолчать.
   */
  const [note, setNote] = useState<string | null>(null);
  const names = new Map(entries.map((e) => [e.id, e.name]));

  /**
   * Отметка о вызове: «видел» и «выполнен».
   *
   * ⚠️ Раньше здесь стоял СВОЙ `fetch` без обработки, в отличие от `save()` выше: обрыв
   * связи бросал исключение, оно уходило из обработчика нажатия в никуда (вызывался он
   * через `void`), и владелец видел ровно ничего — отметка не поставлена, а интерфейс молчал.
   * И тело ответа не читалось ВОВСЕ, то есть причина отказа («Вызов не найден.»)
   * терялась: человек гадал, куда делась его отметка.
   *
   * Теперь сеть, тело и причина отказа — общим правилом (`postJson`, `lib/client-post.ts`).
   */
  async function mark(id: number, what: "seen" | "done") {
    const r = await postJson<CabinetAnswer>(
      "/api/cabinet",
      { action: what, id },
      {
        notOk: "Вызов не найден — попробуйте ещё раз.",
        offline: "Нет связи — отметка не поставлена. Попробуйте ещё раз.",
      },
    );
    if (!r.ok) {
      setNote(r.error);
      return;
    }
    setNote(null);
    const now = new Date().toISOString();
    // Функциональная форма: `rows` из замыкания — снимок на момент нажатия, а отметки
    // можно жать подряд («видел», потом «выполнен»), и вторая затирала бы первую.
    setRows((prev) =>
      prev.map((x) =>
        x.id === id ? { ...x, seenAt: x.seenAt ?? now, doneAt: what === "done" ? now : x.doneAt } : x,
      ),
    );
  }

  return (
    <>
      <section className="cab">
        <h2>Вызовы</h2>
        <p className="page-sub">
          Клиент нажал «Вызвать с адресом» — адрес уже подставлен, звоните ему. Вызовы хранятся{" "}
          {daysText(REQUEST_RETENTION_DAYS)}.
        </p>
        {rows.length === 0 && <p className="page-sub">Вызовов пока нет.</p>}
        <ul className="share-list">
          {rows.map((r) => {
            // Ссылка «позвонить» — только у настоящего номера (правило владельца,
            // `lib/phone-key.ts`). Телефон клиента сервер принимает только как НОМЕР —
            // цифры и разделители номера, ничего кроме (`isPhoneShaped`,
            // `lib/phone-key.ts`), — но ссылку строит владелец правила, а не потребитель.
            const href = telHref(r.phone);
            return (
            <li key={r.id} className={`cab-req ${r.seenAt ? "" : "cab-new"} ${r.doneAt ? "cab-done" : ""}`}>
              <div>
                <b>{r.address}</b>
                {entries.length > 1 && <span className="share-meta"> · {names.get(r.entryId)}</span>}
                <br />
                {href ? (
                  <a className="dir-phone" href={href}>{r.phone}</a>
                ) : (
                  <span className="dir-phone dir-phone-note">{r.phone}</span>
                )}
                {r.note && <span className="share-meta"> · {r.note}</span>}
                <br />
                <span className="share-meta">{dateTimeRu(r.at)}{r.doneAt ? " · выполнен" : r.seenAt ? " · просмотрен" : " · новый"}</span>
              </div>
              {!r.doneAt && (
                <div className="rec-row">
                  {!r.seenAt && <button className="share-revoke" onClick={() => void mark(r.id, "seen")}>видел</button>}
                  <button className="rec-btn" onClick={() => void mark(r.id, "done")}>Выполнен</button>
                </div>
              )}
            </li>
            );
          })}
        </ul>
        {/* Ответ на отметку: отказ или обрыв связи — это ответ, а не тишина. */}
        {note && <p className="rec-error">{note}</p>}
      </section>

      <section className="cab">
        <h2>{entries.length > 1 ? "Мои карточки" : "Моя карточка"}</h2>
        {entries.map((e) => <CardForm key={e.id} entry={e} rating={ratings?.get(e.id)} />)}
      </section>
    </>
  );
}
