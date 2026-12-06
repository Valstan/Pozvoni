"use client";

import { useState } from "react";
import AddressSearch from "@/components/AddressSearch";
import { HoneypotField, honeypotValue } from "@/components/Honeypot";
import { addressToSend, type AddressPick } from "@/lib/address-pick";
import type { ClaimAnswer, OrderAnswer } from "@/lib/market";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE } from "@/lib/form-limits";
import { postJson } from "@/lib/client-post";
import { HONEYPOT_FIELD } from "@/lib/request-input";
// ⚠️ Срок жизни вызова — у владельца сроков (`lib/retention-limits.ts`): его называет человек
// под формой, и регламент удаляет строку по тому же числу.
import { REQUEST_RETENTION_DAYS } from "@/lib/retention-limits";
import { daysText } from "@/lib/plural";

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
  /**
   * Выбранная точка из подсказок и текст поля.
   *
   * ⚠️ Это ДВА разных значения, а не два имени одного. Точка — это координаты выбранной
   * подписи; текст — то, что человек видит в поле. Что из них уедет в запрос, решает
   * владелец правила (`lib/address-pick.ts`), а не форма.
   */
  const [pick, setPick] = useState<AddressPick | null>(null);
  const [address, setAddress] = useState("");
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
    // ⚠️ Форма читается ОДИН раз: из неё идут и поля человека, и значение ловушки для
    // ботов, а две разборки `FormData` разъехались бы (одна — про поля, вторая — про
    // ловушку), и правило «что уходит в запрос — видно в запросе» перестало бы читаться.
    const fd = new FormData(form);
    const data = Object.fromEntries(fd.entries());
    // ⚠️ Что уходит в запрос — общее правило (`lib/address-pick.ts`): адресом едет то, что
    // человек видит в поле, а координаты — только пока они описывают ИМЕННО этот адрес.
    //
    // Раньше здесь стояло `address: hit?.label ?? data.address` — то есть подпись подсказки
    // важнее написанного человеком: стоило исправить адрес после выбора, и в запрос уходило
    // ПРЕЖНЕЕ значение, а бизнес получал адрес, которого человек не выбирал.
    const to = addressToSend(pick, address);
    setState("busy");
    // Сеть, разбор тела и причина отказа — общим правилом (`postJson`,
    // `lib/client-post.ts`).
    //
    // ⚠️ ФОРМА успеха — у владельца (`OrderAnswer`, `lib/market.ts`): формы ответа не было
    // нигде, а роут отдавал `{ ok: true, id }` по памяти — и `NextResponse.json()` принимает
    // `any`, то есть TypeScript тело НЕ проверял вовсе.
    const r = await postJson<OrderAnswer>(
      "/api/order",
      {
        entryId,
        address: to.address,
        lat: to.lat,
        lng: to.lng,
        phone: data.phone,
        note: data.note,
        // Ловушка для ботов — под тем же именем, что читает сервер (`HONEYPOT_FIELD`).
        // Имя и разметка поля — у владельцев, здесь только значение.
        [HONEYPOT_FIELD]: honeypotValue(fd),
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
   * Выбор из подсказок: подпись пишется в поле.
   *
   * ⚠️ Раньше выбранная подпись жила ТОЛЬКО в состоянии, а поле «или впишите адрес» оставалось
   * пустым (`defaultValue` у неконтролируемого поля работает только при появлении, а форма
   * открывается раньше выбора). Потом, если человек правил адрес, в запрос уходила прежняя
   * подпись. Теперь поле управляемое, и в нём видно ровно то, что уедет.
   */
  function pickAddress(hit: AddressPick) {
    setPick(hit);
    setAddress(hit.label);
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
    const r = await postJson<ClaimAnswer>(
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
    //
    // ⚠️ Статус — по форме владельца (`ClaimAnswer`, `lib/market.ts`), а не по копии формы в
    // компоненте: прежде здесь стояло `r.body as { status?: number }`, и TypeScript проверял
    // ответ по КОПИИ. Страховка (`typeof j.status === "number"`) осталась прежней — поведение
    // не меняется, — но разрыв контракта теперь ловится сборкой, а не глазами.
    const j = r.body;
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
            <AddressSearch onPick={pickAddress} />
            <input
              name="address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              maxLength={MAX_ADDRESS}
              placeholder="или впишите адрес"
            />
          </label>
          <label>
            Ваш телефон — чтобы перезвонили
            <input name="phone" required maxLength={MAX_PHONE} inputMode="tel" placeholder="+7 912 000-00-00" />
          </label>
          <label>
            Примечание (не обязательно)
            <input name="note" maxLength={MAX_NOTE} placeholder="подъезд 2, к 18:00" />
          </label>
          <HoneypotField />
          <p className="share-meta">Адрес и телефон увидит только этот бизнес; через {daysText(REQUEST_RETENTION_DAYS)} вызов удалится.</p>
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
