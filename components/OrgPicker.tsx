"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { CATEGORY_LABELS } from "@/lib/category-labels";
import { MAX_ORG_NAME } from "@/lib/form-limits";
import { createSuggestRunner, type SuggestState } from "@/lib/suggest-client";
// Форма ответа — у владельца (`lib/org-search.ts`), а не своя копия здесь: контракт
// «сервер ↔ браузер» должен иметь один текст, иначе разъезд виден только глазами.
// Оценка ранжирования (`score`) — служебная и в браузер не уходит, поэтому её тут нет.
import type { OrgAnswer, OrgSuggestion } from "@/lib/org-search";
// Чтение тела ответа — у владельца (`lib/answer.ts`): правило одно на продукт.
import { readAnswerBody } from "@/lib/answer";

// Поле «Организация» с подсказками — решение владельца 2026-09-10: «начинаешь набивать, и
// если есть похожие — в выпадашке подсказки, если такое такси уже есть».
//
// Приёмы — те же, что у `AddressSearch`: дебаунс, отмена прежнего запроса, чтобы ответы не
// приходили не по порядку. Отличий три, и все про дубли:
//   • строка «нет в списке — это новая организация» видна ВСЕГДА, а не только когда список
//     пуст: подсказка мягкая, и среди похожих часто нет нужной;
//   • отказ сервера по лимиту назван вслух — тихая пустота здесь означала бы, что человек
//     не увидел «Стрелу» и завёл вторую;
//   • клавиатура по образцу WAI-ARIA combobox: стрелки, Enter, Esc; фокус не уходит из поля.
//
// ⚠️ Само правило «ответ — по текущему тексту» — общее (`lib/suggest-client.ts`), как и
// дебаунс. Здесь только отправитель и слова: у подсказок организаций свои.

// Слова, когда подсказки не пришли: и при отказе сервера, и при обрыве связи.
const TROUBLE = "Подсказки сейчас недоступны — впишите название полностью, мы сверим сами.";

export default function OrgPicker({
  value,
  onChange,
  onPick,
  category,
}: {
  value: string;
  onChange: (text: string) => void;
  /** Выбрана существующая организация — или `null`: «это новая». */
  onPick: (org: OrgSuggestion | null) => void;
  /** Категория из формы: не фильтр, а бонус к порядку подсказок. */
  category?: string;
}) {
  const [state, setState] = useState<SuggestState<OrgSuggestion>>({ query: "", hits: [], trouble: null });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const listId = useId();

  const tooShort = value.trim().length < 2;
  /** Ответ относится к текущему тексту — иначе это подсказки прошлого запроса. */
  const fresh = state.query === value;
  const visible = tooShort || !fresh ? [] : state.hits;
  const trouble = fresh ? state.trouble : null;
  /** Ответ по текущему тексту ещё не пришёл: «похожих нет» показывать рано. */
  const waiting = !fresh;
  // Пока ответ не пришёл, список не показывается вовсе: подсказки прошлого текста в списке
  // «похожие организации» выглядели бы как ответ на текущий.
  const shown = open && !tooShort && dismissedFor !== value && !waiting;
  const optionCount = visible.length + 1; // + «новая организация»

  const send = useCallback(
    async (q: string, signal: AbortSignal) => {
      const qs = new URLSearchParams({ q });
      if (category) qs.set("category", category);
      const r = await fetch(`/api/orgs?${qs.toString()}`, { signal });
      // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
      // ответа — формой владельца (`OrgAnswer`, `lib/org-search.ts`).
      const data = await readAnswerBody<OrgAnswer>(r);
      if (!r.ok || data === null || data.throttled || data.unavailable) {
        return { hits: [] as OrgSuggestion[], trouble: TROUBLE };
      }
      return { hits: data.hits ?? [], trouble: null };
    },
    [category],
  );

  const onState = useCallback((s: SuggestState<OrgSuggestion>) => {
    setState(s);
    setActive(-1);
    setOpen(s.trouble === null);
  }, []);

  useEffect(() => {
    if (tooShort) return;
    // Свой отправитель на каждый текст: смена текста (или категории) отменяет прежний
    // запрос СРАЗУ, и ответ по старому тексту не применится.
    const runner = createSuggestRunner<OrgSuggestion>(send, onState, { trouble: TROUBLE });
    runner.ask(value);
    return () => runner.cancel();
  }, [value, tooShort, send, onState]);

  function choose(i: number) {
    if (i >= 0 && i < visible.length) {
      onPick(visible[i]);
      setOpen(false);
    } else {
      onPick(null);
      setDismissedFor(value);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!shown) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % optionCount);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a <= 0 ? optionCount - 1 : a - 1));
    } else if (e.key === "Enter" && active >= 0) {
      // Иначе Enter отправил бы форму, не дав выбрать подсказку.
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    }
  }

  const optionId = (i: number) => `${listId}-o${i}`;

  return (
    <div className="search org-picker">
      <label className="search-label" htmlFor={`${listId}-input`}>
        Организация
      </label>
      <input
        id={`${listId}-input`}
        className="search-input"
        type="text"
        autoComplete="off"
        required
        minLength={2}
        // ⚠️ Верхняя граница — общая (`MAX_ORG_NAME`, `lib/form-limits.ts`): сервер обрезает
        // название по тому же числу. Нижняя — намеренно своя: браузер считает `minlength` в
        // сыром значении, а сервер — в обрезанном, и свести их изменило бы внешнее
        // поведение (приняли бы меньше названий, чем раньше).
        maxLength={MAX_ORG_NAME}
        placeholder="начните набирать: «Стрела», «Ромашка»…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => visible.length > 0 && setOpen(true)}
        role="combobox"
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? optionId(active) : undefined}
      />
      {shown && (
        <ul className="search-hits" id={listId} role="listbox" aria-label="Похожие организации">
          {visible.map((h, i) => (
            <li
              key={h.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className={i === active ? "org-opt is-active" : "org-opt"}
              // Нажатие не должно уводить фокус из поля: иначе список закроется раньше клика.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(i)}
            >
              <span className="hit-label">
                {h.name}
                {h.address && <span className="hit-kind"> · {h.address}</span>}
              </span>
              <span className="hit-kind">
                {CATEGORY_LABELS[h.category]}
                {h.phones.length > 0 && ` · ${h.phones.length} ном.`}
              </span>
            </li>
          ))}
          <li
            id={optionId(visible.length)}
            role="option"
            aria-selected={active === visible.length}
            className={active === visible.length ? "org-opt org-new is-active" : "org-opt org-new"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(visible.length)}
          >
            {visible.length > 0
              ? "Нет в списке — это новая организация"
              : "Похожих нет — это новая организация"}
          </li>
        </ul>
      )}
      {trouble && <p className="search-empty">{trouble}</p>}
    </div>
  );
}
