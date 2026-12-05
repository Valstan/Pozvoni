"use client";

import { useEffect, useRef, useState } from "react";
import KarmaVote from "@/components/KarmaVote";
import { installId } from "@/lib/install-id";
import { phoneKey, isRealPhone, telHref } from "@/lib/phone-key";
import { postJson } from "@/lib/client-post";
import type { KarmaCount } from "@/lib/karma";
// Форма ответа отметки — у владельца (`lib/crowd-signals.ts`): формы ответа не было нигде, а
// роут отдавал `{ ok: true }` по памяти — и `NextResponse.json()` принимает `any`, то есть
// TypeScript тело НЕ проверял вовсе.
import type { SignalAnswer } from "@/lib/crowd-signals";

// Телефоны карточки с вопросом «дозвонились?» после звонка (спринт 5).
//
// Как ловится «вернулся после звонка»: нажатие на tel: уводит из браузера в звонилку, а
// возврат — событие visibilitychange → visible. На настольном браузере звонилки может не
// быть, тогда вопрос показывается по таймеру. Вопрос — не модалка и не обязателен: можно
// не отвечать, и ничего не сломается.
//
// Отметка одна на карточку с устройства в сутки — это правило сервера (первичный ключ
// `crowd.signal`), а здесь просто не спрашиваем второй раз в той же сессии страницы.
//
// ⚠️ Отметка уходит общим правилом (`postJson`, `lib/client-post.ts`): сеть, разбор тела и
// причина отказа — в одном месте. Прежде здесь стоял свой `fetch` с `.catch(() => {})`, то
// есть обрыв связи глотался молча, а человек всё равно получал «Спасибо — это помогло
// другим». Отметка при этом не записывалась: витрина «Быстрый набор» стоит ровно на ней
// (`outcome = 1` — единственный осознанный жест, тапом по витрине её не добыть).
//
// ⚠️ `keepalive` — не украшение: нажатие на `tel:` уводит браузер в звонилку, страница уходит
// в фон, и обычный запрос там мог не дойти.
//
// ⚠️ Поле карточки БЕЗ цифр («по договору», «уточняйте») номером не является, и ссылка
// «позвонить» ему не полагается — как и отметка о звонке, и вопрос «дозвонились?».
//
// Чем это было. Здесь стоял `<a href={telHref(p.number)} onClick={onCall}>` для КАЖДОГО поля
// карточки, а `telHref` отдавал ссылку всегда — в том числе для поля без цифр. То есть
// человек нажимал на «по договору» и получал: ссылку `tel:` без номера (набирать нечего),
// запись отметки о звонке в `crowd.signal` — по полю, по которому никто не звонил, — и
// вопрос «дозвонились?». Ответ «не ответили» на такой вопрос попадал в агрегат карточки,
// а агрегат выбивает карточку из «быстрого набора» (`lib/hot-numbers.ts`, `excluded`).
// То есть карточка без набираемого номера теряла место в витрине из-за клика по полю,
// которое номером не является.
//
// Признак «поле — это номер» — общий (`isRealPhone`, `lib/phone-key.ts`), и ссылка «позвонить»
// берёт его у владельца (`telHref`): владелец сам отказывает, и потребитель не может
// построить ссылку мимо правила.

type Phone = { id?: string | null; number: string; label?: string | null };

type Stage = "idle" | "calling" | "ask" | "thanks";

export default function CallPhones({
  entryId,
  phones,
  karma,
}: {
  entryId: number;
  phones: Phone[];
  /**
   * Карма по номерам этой карточки, ключ — нормализованный номер (`lib/phone-key.ts`).
   * Обычный объект, а не Map: так проще и дешевле переехать через границу сервер→клиент.
   */
  karma?: Record<string, KarmaCount>;
}) {
  const [stage, setStage] = useState<Stage>("idle");
  const [price, setPrice] = useState(false);
  const calledAt = useRef<number | null>(null);
  /** Отметка не записалась — сказать об этом, а не поблагодарить за пустоту. */
  const [note, setNote] = useState<string | null>(null);

  const post = (body: Record<string, unknown>) =>
    postJson<SignalAnswer>(
      "/api/signal",
      { ...body, entryId, installId: installId() },
      {
        notOk: "отметка не записалась — попробуйте ещё раз",
        offline: "нет связи — отметка не записалась",
      },
      { keepalive: true },
    );

  function onCall() {
    if (stage === "thanks") return; // уже отвечали в этой сессии — не переспрашиваем
    calledAt.current = Date.now();
    setStage("calling");
    // Отметка о звонке — не главное (главное ответ на вопрос), но молчать о её провале
    // нельзя: человек должен знать, что сервер ничего не записал.
    void post({ action: "call" }).then((r) => {
      if (!r.ok) setNote(r.error);
    });
  }

  useEffect(() => {
    if (stage !== "calling") return;
    // Вернулись в приложение — спрашиваем. Или прошло 8 с без ухода (десктоп).
    const onVis = () => {
      if (document.visibilityState === "visible" && calledAt.current && Date.now() - calledAt.current > 1500) {
        setStage("ask");
      }
    };
    document.addEventListener("visibilitychange", onVis);
    const t = setTimeout(() => setStage((s) => (s === "calling" ? "ask" : s)), 8000);
    return () => { document.removeEventListener("visibilitychange", onVis); clearTimeout(t); };
  }, [stage]);

  async function answer(outcome: "answered" | "no_answer") {
    const r = await post({ action: "answer", outcome, priceMismatch: price });
    // ⚠️ Ответ не записался — «Спасибо» было бы враньём: человек поблагодарит за отметку,
    // которой нет, и больше её не поставит. Вопрос остаётся на экране, а сервер перезаписывает
    // свою строку — «передумал, последнее слово верное», — то есть отметку можно поставить
    // ещё раз, и второе «да» победит.
    if (!r.ok) {
      setNote(r.error);
      return;
    }
    setNote(null);
    setStage("thanks");
  }

  return (
    <>
      {/* Каждый номер — своя строка: телефон и его карма. Карма именно у номера, а не
          только у организации, — решение владельца: у одной службы бывает несколько
          номеров, и «этот не берут, а по этому отвечают» это разные факты. */}
      <div className="dir-phones">
        {phones.map((p) => {
          const key = phoneKey(p.number);
          // ⚠️ Ссылка «позвонить» — ТОЛЬКО у настоящего номера. Поле без цифр («по
          // договору», «уточняйте») номером не является: звонить в него некуда, и отметка
          // о звонке по нему — ложь, которая потом считается в агрегате карточки и может
          // выбить её из «быстрого набора» («не ответили» по клику на поле, которое
          // номером не является). Признак — общий (`isRealPhone`, `lib/phone-key.ts`),
          // ссылка — оттуда же (`telHref`), и она отказывает сама.
          const href = telHref(p.number);
          return (
            <span key={p.id ?? p.number} className="dir-phone-row">
              {href ? (
                <a className="dir-phone" href={href} onClick={onCall}>
                  {p.number}
                </a>
              ) : (
                <span className="dir-phone dir-phone-note">{p.number}</span>
              )}
              {/* Подпись номера (приёмная, диспетчер…): ставится персоналом в админке.
                  Пусто — без подписи, а не враньё. */}
              {p.label && <span className="dir-phone-label"> · {p.label}</span>}
              {/* Поле без цифр («по договору») номером не является: голосовать не за что.
                  Признак — общий (`isRealPhone`, `lib/phone-key.ts`), а не своя проверка
                  здесь: правило одно на продукт, и копия в потребителе ничем не лучше. */}
              {isRealPhone(p.number) && (
                <KarmaVote entryId={entryId} phone={p.number} count={karma?.[key]} />
              )}
            </span>
          );
        })}
      </div>

      {stage === "ask" && (
        <div className="ask">
          <p className="ask-q">Дозвонились?</p>
          <label className="ask-price">
            <input type="checkbox" checked={price} onChange={(e) => setPrice(e.target.checked)} />
            цена не совпала с указанной
          </label>
          <div className="rec-row">
            <button className="rec-btn" onClick={() => answer("answered")}>Да</button>
            <button className="rec-btn rec-stop" onClick={() => answer("no_answer")}>Не ответили</button>
            <button className="share-revoke" onClick={() => setStage("thanks")}>пропустить</button>
          </div>
        </div>
      )}

      {stage === "thanks" && <p className="ask-thanks">Спасибо — это поможет другим.</p>}
      {note && <p className="rec-error">{note}</p>}
    </>
  );
}
