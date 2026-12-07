"use client";

import { useState } from "react";
// Только тип: сам модуль тянет pg и node:crypto, клиентскому бандлу он недоступен.
import type { ModerationRow } from "@/lib/comments";
import { commentSaid, demandSaid, type DemandAnswer } from "@/lib/cabinet-answer";
import { dateTimeRu } from "@/lib/format";
import { postJson } from "@/lib/client-post";

// Комментарии в кабинете (решение владельца 2026-09-10). Два лица:
//  - персонал: очередь — скрытое тремя жалобами и то, чего потребовал удалить владелец
//    карточки; две кнопки, решение персонала последнее;
//  - владелец карточки: ВСЕ комментарии о ней, включая скрытые, и кнопка «Требую удалить».
//    Удалить сам он не может — справочник, где бизнес стирает критику, врёт посетителю.

const STATE_SAID = ["виден", "скрыт до проверки", "скрыт персоналом", "возвращён персоналом"];

export default function CabinetComments({
  mode,
  rows,
  hiddenDays,
}: {
  mode: "staff" | "owner";
  rows: ModerationRow[];
  /** Срок жизни скрытого — из констант сервера, чтобы текст не разошёлся с кодом. */
  hiddenDays: number;
}) {
  const [said, setSaid] = useState<Record<number, string>>({});

  async function act(id: number, action: "comment_hide" | "comment_restore" | "comment_demand") {
    // ⚠️ Сеть, разбор тела и причина отказа — общим правилом (`postJson`,
    // `lib/client-post.ts`). Слова те же, что и были: «не получилось — обновите страницу»
    // и «нет связи».
    //
    // ⚠️ ФОРМА успеха — у владельца (`lib/cabinet-answer.ts`), и она названа ЗДЕСЬ, в вызове:
    // `postJson<DemandAnswer>` — то есть тело приходит той формой, которую сервер шлёт.
    // Прежде здесь стояла своя копия формы (`r.body as { result?: string }`) — приведение, по
    // которому TypeScript проверял ответ по КОПИИ, а не по той форме, что сервер шлёт на
    // самом деле.
    //
    // ⚠️ Форма одна на все три действия с комментарием (`DemandAnswer`), а поле `result` есть
    // только у требования: у скрытия и возврата его нет вовсе, и TypeScript проверяет ответ
    // приёмкой исхода ТРЕБОВАНИЯ — то есть положить в ответ скрытия чужой исход нельзя.
    const r = await postJson<DemandAnswer>(
      "/api/cabinet",
      { action, id },
      { notOk: "не получилось — обновите страницу", offline: "нет связи" },
    );
    const text = !r.ok
      ? (r.error ?? "не получилось — обновите страницу")
      : action === "comment_demand"
        ? // ⚠️ Слово об исходе — у владельца контракта (`demandSaid`, `lib/cabinet-answer.ts`).
          // Прежде словарь жил здесь (`DEMAND_SAID`), и слова о требовании жили в ОТДЕЛЬНОМ
          // файле от слов о приёмке — то есть «слово об исходе» было написано дважды.
          // И запасным словом был «принято» — то есть на незнакомый исход интерфейс
          // УТВЕРЖДАЛ, что требование принято. Теперь запасное слово честное.
          demandSaid(r.body.result)
        : // ⚠️ Слова о скрытии и возврате — тоже у владельца (`commentSaid`): иначе слово об
          // исходе жило бы в трёх файлах.
          commentSaid(action);
    setSaid((d) => ({ ...d, [id]: text }));
  }

  return (
    <section className="cab">
      <h2>{mode === "staff" ? "Комментарии на проверке" : "Комментарии о ваших карточках"}</h2>
      <p className="page-sub">
        {mode === "staff"
          ? `Сюда попадает скрытое тремя жалобами и то, чего потребовал удалить владелец карточки. Нерассмотренное скрытое удаляется само через ${hiddenDays} суток — решайте раньше, иначе автоскрытие станет тихой цензурой.`
          : "Удалить чужой комментарий вы не можете, но можете потребовать: комментарий скроется до решения персонала, а исход вы увидите здесь."}
      </p>
      {rows.length === 0 && (
        <p className="page-sub">{mode === "staff" ? "Очередь пуста." : "Комментариев пока нет."}</p>
      )}
      <ul className="share-list">
        {rows.map((c) => (
          <li key={c.id} className="cab-claim">
            <div>
              <b>{c.entryName}</b>
              {c.phoneKey && <span className="share-meta"> · о номере {c.phoneKey}</span>}
              <p className="cmt-text">{c.text}</p>
              <span className="share-meta">
                {dateTimeRu(c.at)} · {STATE_SAID[c.state]} · жалоб: {c.reports}
                {c.ownerDemand && " · требование владельца карточки"}
              </span>
            </div>
            {said[c.id] ? (
              <span className="share-meta">{said[c.id]}</span>
            ) : mode === "staff" ? (
              <div className="rec-row">
                <button className="rec-btn rec-stop" onClick={() => void act(c.id, "comment_hide")}>
                  Скрыть насовсем
                </button>
                <button className="share-revoke" onClick={() => void act(c.id, "comment_restore")}>
                  вернуть
                </button>
              </div>
            ) : c.state !== 2 ? (
              <button className="share-revoke" onClick={() => void act(c.id, "comment_demand")}>
                Требую удалить
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
