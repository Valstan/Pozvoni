"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
// Форма ответа — у владельца (`lib/addresses.ts`), а не своя копия здесь: контракт
// «сервер ↔ браузер» должен иметь один текст. ⚠️ Импорт ТОЛЬКО типовой — модуль читает
// справочник с диска (`node:fs`), а в браузер ему нельзя.
import type { Hit, SearchAnswer } from "@/lib/addresses";
// Чтение тела ответа — у владельца (`lib/answer.ts`): правило одно на продукт, и своя
// копия `r.json()` в компоненте была второй половиной разъезда (см. `readAnswerBody`).
import { readAnswerBody } from "@/lib/answer";
import { MAX_ADDRESS_QUERY } from "@/lib/form-limits";
import { createSuggestRunner, type SuggestState } from "@/lib/suggest-client";

// Поиск адреса для карты.
//
// ⚠️ Правило «показанные подсказки относятся к тому тексту, который сейчас в поле» —
// общее (`lib/suggest-client.ts`): и адреса, и организации спрашивают одинаково. Здесь
// только отправитель и слова.
//
// Почему ответ привязан к тексту. Пока ответ не пришёл, на экране не должно быть подсказок
// ПРОШЛОГО запроса: человек печатал «Ленина», а список показывал то, что нашлось на «Ле»,
// — и выбирал адрес, которого он не писал. Поэтому состояние помнит, к какому тексту оно
// относится, а показ берёт только совпадающее.

/** Слова, когда поиск не ответил: и при отказе сервера, и при обрыве связи. */
const TROUBLE = "Поиск сейчас недоступен — попробуйте ещё раз.";

export default function AddressSearch({ onPick }: { onPick: (hit: Hit) => void }) {
  const [query, setQuery] = useState("");
  const [state, setState] = useState<SuggestState<Hit>>({ query: "", hits: [], trouble: null });
  const [open, setOpen] = useState(false);
  const listId = useId();
  const picked = useRef<string | null>(null);

  // Слишком короткий запрос просто ничего не показывает. Раньше здесь стоял
  // setHits([]) внутри эффекта — лишнее состояние там, где хватает вычисления.
  const tooShort = query.trim().length < 2;
  /** Ответ относится к текущему тексту — иначе это подсказки прошлого запроса. */
  const fresh = state.query === query;
  const visible = tooShort || !fresh ? [] : state.hits;
  const trouble = fresh ? state.trouble : null;
  /** Ответ по текущему тексту ещё не пришёл: «ничего не нашлось» показывать рано. */
  const waiting = !fresh;

  const send = useCallback(async (q: string, signal: AbortSignal) => {
    const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal });
    // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
    // ответа — формой владельца (`SearchAnswer`, `lib/addresses.ts`). Своя копия того и
    // другого стояла здесь: `await r.json()` разбирает тело-`null` без ошибки и возвращает
    // `null`, и следующая строка бросала `TypeError` — а ловил её ВНЕШНИЙ `catch`, тот,
    // что честно различает «связь оборвалась». То есть сервер ОТВЕТИЛ, а человек читал
    // «Поиск сейчас недоступен».
    const data = await readAnswerBody<SearchAnswer>(r);
    // ⚠️ Отказ по потолку — это ответ, а не пустота. Раньше тело ответа читалось как
    // «hits» и 429 превращался в пустой список, а пустой список в этом поле читается
    // как «в Малмыже такого адреса нет». То есть при перегрузе человек получал ложь
    // вместо «попробуйте ещё раз». Теперь причина названа.
    if (!r.ok || data === null || data.throttled) return { hits: [] as Hit[], trouble: TROUBLE };
    return { hits: data.hits ?? [], trouble: null };
  }, []);

  const onState = useCallback((s: SuggestState<Hit>) => {
    setState(s);
    // Список открыт, когда ответ пришёл и в нём что-то сказано; при отказе его нет.
    setOpen(s.trouble === null);
  }, []);

  useEffect(() => {
    // Слишком короткий запрос ничего не спрашивает. Выбор из списка подставляет название
    // в поле — без этой проверки подстановка считалась бы новым вводом и список открывался
    // бы снова поверх карты.
    if (tooShort) return;
    if (query === picked.current) return;
    // Свой отправитель на каждый текст: смена текста отменяет прежний запрос СРАЗУ
    // (очистка эффекта), и ответ по старому тексту не применится.
    const runner = createSuggestRunner<Hit>(send, onState, { trouble: TROUBLE });
    runner.ask(query);
    return () => runner.cancel();
  }, [query, tooShort, send, onState]);

  function pick(hit: Hit) {
    picked.current = hit.label;
    onPick(hit);
    setQuery(hit.label);
    setOpen(false);
  }

  return (
    <div className="search">
      <label className="search-label" htmlFor={`${listId}-input`}>
        Куда едем
      </label>
      <input
        id={`${listId}-input`}
        className="search-input"
        type="search"
        autoComplete="off"
        placeholder="улица и дом — например, Ленина 12"
        // ⚠️ Длина запроса — общим правилом (`MAX_ADDRESS_QUERY`, `lib/form-limits.ts`): сервер
        // обрезает запрос по тому же числу, и без этого человек вписал бы длиннее, а сервер
        // молча искал бы по обрезанному — то есть правило, о котором он и не знал.
        maxLength={MAX_ADDRESS_QUERY}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onFocus={() => visible.length > 0 && setOpen(true)}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
      />
      {open && visible.length > 0 && (
        <ul className="search-hits" id={listId} role="listbox">
          {visible.map((hit) => (
            <li key={`${hit.kind}:${hit.label}:${hit.lat}:${hit.lon}`}>
              <button type="button" role="option" aria-selected="false" onClick={() => pick(hit)}>
                <span className="hit-label">{hit.label}</span>
                <span className="hit-kind">{hit.kind === "address" ? "адрес" : "улица"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {trouble && <p className="search-empty">{trouble}</p>}
      {open && !trouble && !tooShort && !waiting && visible.length === 0 && (
        <p className="search-empty">В Малмыже такого адреса нет</p>
      )}
    </div>
  );
}
