"use client";

import { useState } from "react";
import type { Entry } from "@/payload-types";
import type { RequestRow } from "@/lib/market";
import type { RatingStats } from "@/lib/ratings";
import CabinetWorkers from "@/components/CabinetWorkers";
import {
  MAX_ADDRESS,
  MAX_DESCRIPTION,
  MAX_HOURS,
  MAX_PRICE_LABEL,
  MAX_PRICE_VALUE,
  MAX_PRICES,
} from "@/lib/form-limits";

// Кабинет владельца: карточка (описание, адрес, часы, цены) и вызовы с адресом.
//
// Название, телефоны и категорию владелец не правит — это то, что персонал проверял
// звонком; их меняют через персонал. Всё остальное — его.

type PriceRow = { label: string; value: string };

function CardForm({ entry, rating }: { entry: Entry; rating?: RatingStats }) {
  const [description, setDescription] = useState(entry.description ?? "");
  const [address, setAddress] = useState(entry.address ?? "");
  const [hours, setHours] = useState(entry.hours ?? "");
  const [prices, setPrices] = useState<PriceRow[]>(
    (entry.prices ?? []).map((p) => ({ label: p.label, value: p.value })),
  );
  const [state, setState] = useState<"idle" | "busy" | "saved" | "error">("idle");

  async function save() {
    setState("busy");
    const r = await fetch("/api/cabinet", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ action: "card", id: entry.id, description, address, hours, prices }),
    });
    setState(r.ok ? "saved" : "error");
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
        {state === "error" && <p className="suggest-error">Не сохранилось — попробуйте ещё раз.</p>}
      </div>
      <CabinetWorkers entryId={entry.id} workers={rating?.workers ?? []} avg={rating?.avg ?? 0} count={rating?.count ?? 0} />
    </div>
  );
}

export default function CabinetOwner({ entries, requests, ratings }: { entries: Entry[]; requests: RequestRow[]; ratings?: Map<number, RatingStats> }) {
  const [rows, setRows] = useState(requests);
  const names = new Map(entries.map((e) => [e.id, e.name]));

  async function mark(id: number, what: "seen" | "done") {
    const r = await fetch("/api/cabinet", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ action: what, id }),
    });
    if (r.ok) {
      const now = new Date().toISOString();
      setRows(rows.map((x) => (x.id === id ? { ...x, seenAt: x.seenAt ?? now, doneAt: what === "done" ? now : x.doneAt } : x)));
    }
  }

  return (
    <>
      <section className="cab">
        <h2>Вызовы</h2>
        <p className="page-sub">
          Клиент нажал «Вызвать с адресом» — адрес уже подставлен, звоните ему. Вызовы хранятся
          30 дней.
        </p>
        {rows.length === 0 && <p className="page-sub">Вызовов пока нет.</p>}
        <ul className="share-list">
          {rows.map((r) => (
            <li key={r.id} className={`cab-req ${r.seenAt ? "" : "cab-new"} ${r.doneAt ? "cab-done" : ""}`}>
              <div>
                <b>{r.address}</b>
                {entries.length > 1 && <span className="share-meta"> · {names.get(r.entryId)}</span>}
                <br />
                <a className="dir-phone" href={`tel:${r.phone.replace(/[^\d+]/g, "")}`}>{r.phone}</a>
                {r.note && <span className="share-meta"> · {r.note}</span>}
                <br />
                <span className="share-meta">{new Date(r.at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}{r.doneAt ? " · выполнен" : r.seenAt ? " · просмотрен" : " · новый"}</span>
              </div>
              {!r.doneAt && (
                <div className="rec-row">
                  {!r.seenAt && <button className="share-revoke" onClick={() => void mark(r.id, "seen")}>видел</button>}
                  <button className="rec-btn" onClick={() => void mark(r.id, "done")}>Выполнен</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="cab">
        <h2>{entries.length > 1 ? "Мои карточки" : "Моя карточка"}</h2>
        {entries.map((e) => <CardForm key={e.id} entry={e} rating={ratings?.get(e.id)} />)}
      </section>
    </>
  );
}
