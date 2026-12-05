"use client";

import { useState } from "react";
import { installId } from "@/lib/install-id";
import type { RateAnswer, WorkerStats } from "@/lib/ratings";
// Чтение тела ответа и причина отказа — у владельца (`lib/answer.ts`): правило одно на
// продукт, и своя копия `r.json()` стояла здесь.
import { errorText, readAnswerBody } from "@/lib/answer";
import { MAX_STARS, MIN_STARS } from "@/lib/form-limits";

// Звёзды на карточке (спринт 9): фирме или, если бизнес завёл работников, конкретному
// человеку. Только числа — текста нет по построению. Голос за день можно поменять.

export default function RateWidget({ entryId, workers }: { entryId: number; workers: WorkerStats[] }) {
  const [who, setWho] = useState(0);
  const [given, setGiven] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function send(stars: number) {
    setGiven(stars);
    try {
      const r = await fetch("/api/rate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ entryId, workerId: who, stars, installId: installId() }),
      });
      // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
      // ответа — формой владельца (`RateAnswer`, `lib/ratings.ts`).
      //
      // Раньше тело читалось своей копией правила, и при ответе без тела (`null`) строка
      // `j.error` бросала `TypeError` — а ловил его ВНЕШНИЙ `catch`, тот, что различает
      // «связь оборвалась». То есть сервер ОТВЕТИЛ отказом («Слишком часто — попробуйте
      // позже»), а человек читал «нет связи».
      if (!r.ok) {
        const body = await readAnswerBody<RateAnswer>(r);
        setNote(errorText(body) ?? "не принято");
        setGiven(null);
      } else setNote(null);
    } catch { setNote("нет связи"); setGiven(null); }
  }

  return (
    <div className="rate">
      {workers.length > 0 && (
        <select className="rate-who" value={who} onChange={(e) => { setWho(Number(e.target.value)); setGiven(null); }}>
          <option value={0}>оценить фирму</option>
          {workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      )}
      <span className="rate-stars" role="group" aria-label="Оценка от 1 до 5">
        {/* ⚠️ Ряд звёзд — по общему правилу (`MIN_STARS`/`MAX_STARS`, `lib/form-limits.ts`):
            те же числа, что проверяет сервер и что называет текст отказа. Раньше ряд был
            написан руками (`[1, 2, 3, 4, 5]`), и потолок, поднятый на сервере, разъехался бы
            с кнопками молча. */}
        {Array.from({ length: MAX_STARS - MIN_STARS + 1 }, (_, i) => i + MIN_STARS).map((s) => (
          <button
            key={s}
            type="button"
            className={`rate-star ${given !== null && s <= given ? "rate-on" : ""}`}
            aria-label={`${s} из 5`}
            onClick={() => void send(s)}
          >
            ★
          </button>
        ))}
      </span>
      {given !== null && <span className="share-meta">спасибо, {given} из 5</span>}
      {note && <span className="rec-error">{note}</span>}
    </div>
  );
}
