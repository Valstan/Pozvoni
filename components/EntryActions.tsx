"use client";

import { useState } from "react";
import AddressSearch from "@/components/AddressSearch";
import type { Hit } from "@/components/MapView";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";
import { postJson } from "@/lib/client-post";

// Действия на карточке справочника (спринт 8): «Вызвать с адресом» (если у карточки есть
// владелец, который вызов увидит) и «Это мой бизнес» (вошедшему, пока владельца нет).

export default function EntryActions({
  entryId,
  hasOwner,
  viewer,
  claimed,
}: {
  entryId: number;
  hasOwner: boolean;
  viewer: { id: number; role: string } | null;
  /** Заявка этого посетителя уже есть (0 ждёт / 1 подтверждена / 2 отклонена). */
  claimed: number | null;
}) {
  const [open, setOpen] = useState(false);
  const [hit, setHit] = useState<Hit | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  const [claim, setClaim] = useState<number | null>(claimed);
  /**
   * Ответ на заявку «это мой бизнес». Отдельное поле, а не `message`: `message` показывает
   * ошибку ФОРМЫ вызова, и затирать её заявкой — значит стереть у человека одну ошибку другой.
   */
  const [claimNote, setClaimNote] = useState<string | null>(null);

  async function order(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    setState("busy");
    // Сеть, разбор тела и причина отказа — общим правилом (`postJson`,
    // `lib/client-post.ts`).
    const r = await postJson(
      "/api/order",
      {
        entryId,
        address: hit?.label ?? data.address,
        lat: hit?.lat ?? null,
        lng: hit?.lon ?? null,
        phone: data.phone,
        note: data.note,
        website: data.website,
      },
      { notOk: "Не получилось.", offline: "Нет связи." },
    );
    if (!r.ok) {
      setMessage(r.error);
      setState("error");
      return;
    }
    setState("done");
  }

  /**
   * Заявка «это мой бизнес».
   *
   * ⚠️ Раньше здесь стоял СВОЙ `fetch` без обработки, в отличие от `order()` выше: обрыв
   * связи бросал исключение, оно уходило из обработчика нажатия в никуда (вызывался он через
   * `void`), и человек видел ровно ничего — заявка не подана, а интерфейс молчал. И при
   * отказе сервера (409 «у этой карточки уже есть владелец», 401 «нужно войти») не было
   * НИКАКОЙ реакции: тело ответа не читалось вовсе, кнопка оставалась, и человек гадал.
   *
   * Теперь сеть, тело и причина отказа — общим правилом (`postJson`,
   * `lib/client-post.ts`): отказ назван словами сервера, обрыв — своими.
   */
  async function claimIt() {
    const r = await postJson(
      "/api/claim",
      { entryId },
      {
        notOk: "Заявку отправить не получилось — попробуйте ещё раз.",
        offline: "Нет связи — заявка не отправлена. Попробуйте ещё раз.",
      },
    );
    if (!r.ok) {
      setClaimNote(r.error);
      return;
    }
    setClaimNote(null);
    // ⚠️ Состояние заявки — ОТ СЕРВЕРА, а не «заявка отправлена» по умолчанию.
    //
    // Раньше здесь стояло безусловное `setClaim(0)`, то есть «заявка отправлена — мы позвоним
    // подтвердить» ЛЮБОЙ ответ сервера. Но сервер различал: заявка могла остаться прежней —
    // отклонённой персоналом или уже подтверждённой, — потому что кнопка переоткрывает только
    // истёкшую (статус 3), а решение человека обойти нельзя. Человек, чью заявку отклонили,
    // ждал звонка, которого не будет, — и интерфейс говорил, что всё в порядке. Замерено на
    // живой базе: сервер отвечает «exists», в базе status = 2, на экране «заявка отправлена».
    //
    // Теперь рисуем по статусу — тем же правилом, что и при первой отрисовке карточки
    // (`claimed` с сервера), то есть правило одно.
    const j = r.body as { status?: number };
    setClaim(typeof j.status === "number" ? j.status : 0);
  }

  return (
    <div className="entry-actions">
      {hasOwner && state !== "done" && !open && (
        <button className="rec-btn" type="button" onClick={() => setOpen(true)}>Вызвать с адресом</button>
      )}
      {hasOwner && open && state !== "done" && (
        <form className="suggest-form" onSubmit={order}>
          <label>
            Откуда забрать
            <AddressSearch onPick={setHit} />
            <input name="address" maxLength={MAX_ADDRESS} placeholder="или впишите адрес" defaultValue={hit?.label ?? ""} />
          </label>
          <label>
            Ваш телефон — чтобы перезвонили
            <input name="phone" required maxLength={MAX_PHONE} inputMode="tel" placeholder="+7 912 000-00-00" />
          </label>
          <label>
            Примечание (не обязательно)
            <input name="note" maxLength={MAX_NOTE} placeholder="подъезд 2, к 18:00" />
          </label>
          <input name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: "-9999px" }} />
          <p className="share-meta">Адрес и телефон увидит только этот бизнес; через 30 дней вызов удалится.</p>
          <div className="rec-row">
            <button type="submit" disabled={state === "busy"}>{state === "busy" ? "Отправляю…" : "Вызвать"}</button>
            <button type="button" className="share-revoke" onClick={() => setOpen(false)}>отмена</button>
          </div>
          {state === "error" && <p className="suggest-error">{message}</p>}
        </form>
      )}
      {state === "done" && <p className="suggest-done">Вызов отправлен — вам перезвонят.</p>}

      {/* Истёкшая заявка (3) снова показывает кнопку: до неё не дошли руки персонала, и
          запирать человека навсегда из-за этого нельзя. Отклонённая (2) — решение
          человека, её кнопкой не обходят. */}
      {!hasOwner && viewer && viewer.role !== "superadmin" && (
        claim === null || claim === 3
          ? (
            <>
              <button className="share-revoke" type="button" onClick={() => void claimIt()}>Это мой бизнес</button>
              {claim === 3 && <span className="share-meta">прошлая заявка истекла без ответа</span>}
              {/* Ответ на заявку: отказ сервера или обрыв связи — это ответ, а не тишина. */}
              {claimNote && <p className="suggest-error">{claimNote}</p>}
            </>
          )
          : <span className="share-meta">{claim === 0 ? "заявка отправлена — мы позвоним подтвердить" : claim === 1 ? "ваша карточка" : "заявка отклонена"}</span>
      )}
    </div>
  );
}
