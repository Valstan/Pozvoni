"use client";

import { useState } from "react";
import OrgPicker from "@/components/OrgPicker";
import { HoneypotField, honeypotValue } from "@/components/Honeypot";
import { CATEGORY_LABELS } from "@/lib/category-labels";
import { CATEGORIES } from "@/lib/sites";
import { MAX_ADDRESS, MAX_NOTE, MAX_PHONE, MAX_SUGGEST_PHONES } from "@/lib/form-limits";
import { HONEYPOT_FIELD } from "@/lib/request-input";
// ⚠️ Правило «есть ли такой номер у карточки» — у ВЛАДЕЛЬЦА (`lib/entry-phones.ts`).
// Здесь стояла своя копия: свой набор ключей и своя проверка «есть ли такой номер». Правка
// правила в одном месте ничего не сказала бы этой форме, — а форма говорит человеку
// «этот номер у неё уже есть».
import { isPhoneOnCard } from "@/lib/entry-phones";
// Форма выбранной подсказки — у владельца (`lib/org-search.ts`). Раньше её брали из
// компонента подсказок: контракт «сервер ↔ браузер» жил в двух местах, и правка одного
// не говорила бы другому.
import type { OrgSuggestion } from "@/lib/org-search";
// Форма ответа предложения — у владельца (`lib/entry-edits.ts`): формы ответа не было нигде,
// а роут отдавал `{ ok: true }` по памяти — и `NextResponse.json()` принимает `any`, то есть
// TypeScript тело НЕ проверял вовсе.
import type { SuggestAnswer } from "@/lib/entry-edits";
// Чтение тела ответа и причина отказа — у владельца (`lib/answer.ts`): правило одно на
// продукт, и своя копия `r.json()` стояла здесь.
import { errorText, readAnswerBody } from "@/lib/answer";

// Форма «предложить номер». Предложение уходит на проверку и публикуется только после
// решения персонала — форма честно говорит об этом человеку.
//
// С 2026-09-10 форма про два сценария (решение владельца): новой организации и нового
// номера у организации, которая уже есть. Сначала поле «Организация» с подсказками: выбрал
// существующую — форма просит только номера и не спрашивает категорию (она у карточки уже
// есть); не нашёл — это новая, и тогда нужна категория.

// ⚠️ Границы полей — общими правилами (`lib/form-limits.ts`): те же числа стоят в серверном
// роуте, и правило обязано быть одно. Пока числа стояли здесь отдельно, правка серверной
// половины разъезжалась с формой молча — сервер обрезал тихо, а форма показывала другое.

/**
 * Один текст на все исходы. Сервер, не найдя организацию в подсказке, сам сверит название и
 * положит номер к существующей — и форма не должна подтверждать, нашлось ли что-то: иначе
 * она стала бы оракулом очереди модерации.
 */const DONE_TEXT =
  "Спасибо! Отправлено на проверку. Если такая организация у нас уже есть или уже " +
  "предложена — номер добавится к ней, а не появится вторая карточка.";

export default function SuggestForm({
  defaultCategory = "taxi",
}: {
  /**
   * Какая категория выбрана заранее. Приходит из полки, с которой человек пришёл: с
   * пустой плашки «Магазины» он попадает прямо сюда по якорю, и форма, открытая на
   * «Такси», отправила бы магазин в такси.
   */
  defaultCategory?: string;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<OrgSuggestion | null>(null);
  const [category, setCategory] = useState(defaultCategory);
  const [phones, setPhones] = useState<string[]>([""]);
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");

  // Номер, который у выбранной организации уже есть, отправлять незачем. Сверка по тому же
  // ключу, что у сервера и у кармы (`lib/phone-key.ts`): «8912…» и «+7 912 …» — один номер.
  //
  // ⚠️ Правило «есть ли такой номер у карточки» — у владельца (`isPhoneOnCard`,
  // `lib/entry-phones.ts`), а здесь только подсказка: решение всё равно за персоналом.
  // Поля подсказки приходят строками (`OrgSuggestion.phones`), а владелец ждёт поля карточки —
  // поэтому здесь только перебор формы, а не правила.
  const cardPhones = (picked?.phones ?? []).map((number) => ({ number }));
  const isKnown = (p: string) => picked !== null && p.trim() !== "" && isPhoneOnCard(p, cardPhones);

  function reset() {
    setName("");
    setPicked(null);
    setCategory(defaultCategory);
    setPhones([""]);
    setAddress("");
    setNote("");
    setMessage("");
    setState("idle");
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Ловушка для ботов — значение из формы, под тем же именем, что читает сервер
    // (`HONEYPOT_FIELD`). Разметка поля — у владельца (`components/Honeypot.tsx`).
    const trap = honeypotValue(new FormData(event.currentTarget));
    const fresh = phones.map((p) => p.trim()).filter((p) => p !== "" && !isKnown(p));
    if (fresh.length === 0) {
      setMessage(
        picked
          ? "Все эти номера у организации уже указаны — добавлять нечего."
          : "Нужен хотя бы один телефон.",
      );
      setState("error");
      return;
    }

    setState("busy");
    try {
      const r = await fetch("/api/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryId: picked?.id,
          name: picked ? picked.name : name,
          category: picked ? picked.category : category,
          phones: fresh,
          // Адрес — только новой организации: у выбранной карточка не трогается вовсе.
          ...(!picked && address.trim() ? { address: address.trim() } : {}),
          note,
          [HONEYPOT_FIELD]: trap,
        }),
      });
      const body = await readAnswerBody<SuggestAnswer>(r);
      if (!r.ok) {
        // ⚠️ Причина отказа — общим правилом (`errorText`, `lib/answer.ts`): сервер
        // ответил, и его слова доходят до человека. Раньше тело читалось своей копией
        // правила, а при ответе без тела (`null`) строка `json.error` бросала `TypeError` —
        // и ловил её ВНЕШНИЙ `catch`, тот, что различает «связь оборвалась». То есть сервер
        // ОТВЕТИЛ отказом, а человек читал «проверьте связь».
        setMessage(errorText(body) ?? "Не получилось отправить.");
        setState("error");
        return;
      }
      setState("done");
    } catch {
      setMessage("Не получилось отправить — проверьте связь.");
      setState("error");
    }
  }

  return (
    // Якорь: на него ведут пустые плашки витрины («Собираем — добавьте первый номер»).
    <section className="suggest" id="predlozhit">
      <h2>Предложить номер</h2>
      <p className="page-sub">
        Знаете службу, которой здесь нет, или ещё один номер известной? Начните набирать
        название — если она уже есть, выберите её из подсказки. Номер появится после проверки.
      </p>
      {state === "done" ? (
        <>
          <p className="suggest-done">{DONE_TEXT}</p>
          <button type="button" className="share-revoke" onClick={reset}>
            предложить ещё
          </button>
        </>
      ) : (
        <form className="suggest-form" onSubmit={submit}>
          {picked ? (
            <div className="org-chip">
              <span>
                <b>{picked.name}</b> · {CATEGORY_LABELS[picked.category]}
              </span>
              <span className="share-meta">
                уже в справочнике{picked.phones.length > 0 && `: ${picked.phones.join(", ")}`}
              </span>
              <button type="button" className="share-revoke" onClick={() => setPicked(null)}>
                другая организация
              </button>
            </div>
          ) : (
            <>
              <OrgPicker
                value={name}
                onChange={setName}
                onPick={(org) => {
                  if (org) {
                    setPicked(org);
                    setAddress("");
                  }
                }}
                category={category}
              />
              <label>
                Категория
                <select value={category} onChange={(e) => setCategory(e.target.value)}>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY_LABELS[c]}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          <fieldset className="phone-set">
            <legend>{picked ? "Новый номер этой организации" : "Телефон"}</legend>
            {phones.map((p, i) => (
              <div key={i} className="phone-row">
                <input
                  value={p}
                  onChange={(e) =>
                    setPhones((ps) => ps.map((x, j) => (j === i ? e.target.value : x)))
                  }
                  inputMode="tel"
                  maxLength={MAX_PHONE}
                  required={i === 0}
                  placeholder="+7 912 000-00-00"
                  aria-label={`Телефон ${i + 1}`}
                />
                {phones.length > 1 && (
                  <button
                    type="button"
                    className="share-revoke"
                    onClick={() => setPhones((ps) => ps.filter((_, j) => j !== i))}
                  >
                    убрать
                  </button>
                )}
                {isKnown(p) && <span className="share-meta">этот номер у неё уже есть</span>}
              </div>
            ))}
            {phones.length < MAX_SUGGEST_PHONES && (
              <button
                type="button"
                className="share-revoke"
                onClick={() => setPhones((ps) => [...ps, ""])}
              >
                + ещё номер
              </button>
            )}
          </fieldset>

          {/* Адрес — только новой организации: у выбранной карточка не трогается вовсе. */}
          {!picked && (
            <label>
              Адрес (не обязательно)
              <input
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                maxLength={MAX_ADDRESS}
                placeholder="ул. Ленина, 31"
              />
            </label>
          )}
          <label>
            Примечание (цены, направления — не обязательно)
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={MAX_NOTE}
              placeholder="по городу от 100 ₽"
            />
          </label>
          {/* honeypot: люди его не видят, боты заполняют — разметка у владельца */}
          <HoneypotField />
          <button type="submit" disabled={state === "busy"}>
            {state === "busy" ? "Отправляю…" : "Отправить на проверку"}
          </button>
          {state === "error" && <p className="suggest-error">{message}</p>}
        </form>
      )}
    </section>
  );
}
