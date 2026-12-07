"use client";

import { useState } from "react";
import type { Claim } from "@/lib/market";
import type { EntryEdit } from "@/lib/entry-edits";
import { claimSaid, editSaid, type CabinetAnswer, type EditAnswer } from "@/lib/cabinet-answer";
import { telHref } from "@/lib/phone-key";
import { dateTimeRu } from "@/lib/format";
import { postJson } from "@/lib/client-post";

// Персоналу: заявки «это мой бизнес». Подтверждение — только после звонка по номеру из
// справочника: тот, кто отвечает по номеру, и есть бизнес. Кнопка так и подписана.
//
// С 2026-09-10 здесь же очередь новых номеров к организациям, которые уже есть в
// справочнике (lib/entry-edits.ts). Правило то же: номер попадает в карточку только после
// звонка по нему — ответили от этой организации, значит номер её.

export default function CabinetStaff({ claims, edits }: { claims: Claim[]; edits: EntryEdit[] }) {
  const [done, setDone] = useState<Record<number, "approved" | "rejected">>({});
  const [editDone, setEditDone] = useState<Record<number, string>>({});
  /**
   * Отказ — СВОЙ у каждой очереди.
   *
   * ⚠️ Здесь ДВЕ очереди (новые номера к организациям и заявки на владение), а отказ был
   * ОДНИМ на обе. Он и рисовался внизу второй очереди — то есть отказ от действия в первой
   * («У карточки уже 10 номеров — поправьте её в админке») человек видел под заголовком
   * «Заявки на владение», под чужим списком. Нажавший рядом с кнопкой не видел причины
   * своего отказа нигде, и персонал гадал, что кнопка не сработала.
   *
   * Ровно то, что `components/EntryActions.tsx` уже развёл на два поля: ошибку одной формы
   * нельзя затирать ошибкой другой.
   */
  const [editNote, setEditNote] = useState<string | null>(null);
  const [claimNote, setClaimNote] = useState<string | null>(null);

  /**
   * Один запрос к кабинету — сеть, разбор тела и причина отказа в одном месте.
   *
   * ⚠️ Раньше здесь жили две почти одинаковые функции (`act` и `actEdit`), и обе молчали о
   * сети: `fetch` бросал, исключение уходило из обработчика нажатия в никуда (вызывался он
   * через `void`), и персонал видел ровно ничего — заявка не подтверждена, а интерфейс молчал.
   *
   * ⚠️ И вторая беда: `act` тело ответа не читала вовсе, поэтому отказ с осмысленным
   * текстом («У этой карточки уже есть владелец — заявку подтвердить нельзя») показывался
   * безликим «не получилось — обновите страницу». Ровно то же делал `actEdit` — но правильно,
   * то есть логика «прочитать причину отказа» жила в двух местах и в двух видах.
   *
   * Теперь механизм общий (`postJson`, `lib/client-post.ts`) — а слова здесь те же, что и
   * были: «не получилось — обновите страницу» и «нет связи — попробуйте ещё раз».
   *
   * ⚠️ ФОРМА успеха — у владельца (`lib/cabinet-answer.ts`), и она названа ЗДЕСЬ, в вызове:
   * `post<CabinetAnswer>` для заявки на владение и `post<EditAnswer>` для приёмки правки —
   * то есть тело приходит той формой, которую сервер шлёт. Прежде здесь стояла своя копия
   * формы (`r.body as { result?: string }`) — приведение, которое было ложью (поле могло
   * прийти не строкой) и по которому TypeScript проверял ответ по КОПИИ, а не по той форме,
   * что сервер шлёт на самом деле.
   *
   * ⚠️ Форма у ЗАЯВКИ и у ПРАВКИ разные, и это не придирка: исход есть только у приёмки
   * правки, и он из набора приёмки (`EditResult`). Общая форма разрешала бы положить в ответ
   * приёмки исход требования (`hidden`, `removed`) — а браузер нарисовал бы «добавлено в
   * карточку», то есть соврал бы о действии персонала.
   *
   * Поле отказа в форму успеха НЕ входит: причину отказа уже назвал `postJson` (по общему
   * правилу `errorText`, `lib/answer.ts`), и она лежит в `r.error`.
   */
  async function post<T extends object>(body: Record<string, unknown>) {
    const r = await postJson<T>("/api/cabinet", body, {
      notOk: "не получилось — обновите страницу",
    });
    const j = r.body;
    if (!r.ok) return { ok: false as const, error: r.error, j };
    return { ok: true as const, error: null, j };
  }

  async function act(id: number, action: "approve" | "reject") {
    const r = await post<CabinetAnswer>({ action, id });
    if (!r.ok) {
      setClaimNote(r.error);
      return;
    }
    setClaimNote(null);
    setDone((d) => ({ ...d, [id]: action === "approve" ? "approved" : "rejected" }));
  }

  async function actEdit(id: number, action: "edit_approve" | "edit_reject") {
    const r = await post<EditAnswer>({ action, id });
    if (!r.ok) {
      setEditNote(r.error);
      return;
    }
    setEditNote(null);
    // ⚠️ Слово об исходе — у владельца контракта (`editSaid`, `lib/cabinet-answer.ts`).
    // Прежде словарь жил здесь (`EDIT_SAID`), и слова о приёмке и о требовании жили в РАЗНЫХ
    // файлах — то есть «слово об исходе» было написано дважды и разъехаться могло молча.
    //
    // ⚠️ И исход приёмки был написан тут же строкой: `action === "edit_reject" ? "rejected" : …`
    // — то есть потребитель знал значение контракта и подставлял его САМ, минуя ответ сервера.
    // Теперь исход называет сервер (поле `result`), а потребитель только переводит его в
    // слово: для отклонения сервер шлёт `rejected` — то же слово, что было раньше.
    setEditDone((d) => ({ ...d, [id]: editSaid(r.j.result) }));
  }

  return (
    <>
      <section className="cab">
        <h2>Новые номера к организациям</h2>
        <p className="page-sub">
          Посетители предложили номер к карточке, которая уже есть. Позвоните по новому номеру:
          ответили от этой организации — добавляйте.
        </p>
        {edits.length === 0 && <p className="page-sub">Предложений нет.</p>}
        <ul className="share-list">
          {edits.map((e) => {
            // Ссылка «позвонить» — только у настоящего номера (правило владельца,
            // `lib/phone-key.ts`). Предложенный номер проходит приёмку с цифрами, но
            // ссылку строит владелец правила, а не потребитель.
            const href = telHref(e.raw);
            return (
            <li key={e.id} className="cab-claim">
              <div>
                <b>{e.entryName}</b>
                {e.entryStatus === "draft" && (
                  <span className="share-meta"> · карточка ещё черновик</span>
                )}
                <br />
                новый номер: {href ? <a href={href}>{e.raw}</a> : <span>{e.raw}</span>}
                {e.entryPhones.length > 0 && (
                  <>
                    <br />
                    <span className="share-meta">уже в карточке: {e.entryPhones.join(", ")}</span>
                  </>
                )}
                {e.note && (
                  <>
                    <br />
                    <span className="share-meta">примечание: {e.note}</span>
                  </>
                )}
                <br />
                <span className="share-meta">{dateTimeRu(e.at)}</span>
              </div>
              {editDone[e.id] ? (
                <span className="share-meta">{editDone[e.id]}</span>
              ) : (
                <div className="rec-row">
                  <button className="rec-btn" onClick={() => void actEdit(e.id, "edit_approve")}>
                    Позвонил, добавляю
                  </button>
                  <button className="share-revoke" onClick={() => void actEdit(e.id, "edit_reject")}>
                    отклонить
                  </button>
                </div>
              )}
            </li>
            );
          })}
        </ul>
        {/* Отказ — под своей очередью: нажавший «Позвонил, добавляю» должен видеть причину
            отказа здесь, а не под заголовком другой очереди. */}
        {editNote && <p className="rec-error">{editNote}</p>}
      </section>

      <section className="cab">
        <h2>Заявки на владение</h2>
        {claims.length === 0 && <p className="page-sub">Заявок нет.</p>}
        <ul className="share-list">
          {claims.map((c) => (
            <li key={c.id} className="cab-claim">
              <div>
                <b>{c.entryName}</b> — {c.entryPhones.join(", ")}
                <br />
                <span className="share-meta">заявил: {c.userLabel} · {dateTimeRu(c.at)}</span>
              </div>
              {done[c.id] ? (
                <span className="share-meta">{claimSaid(done[c.id] === "approved")}</span>
              ) : (
                <div className="rec-row">
                  <button className="rec-btn" onClick={() => void act(c.id, "approve")}>Позвонил, подтверждаю</button>
                  <button className="share-revoke" onClick={() => void act(c.id, "reject")}>отклонить</button>
                </div>
              )}
            </li>
          ))}
        </ul>
        {claimNote && <p className="rec-error">{claimNote}</p>}
      </section>
    </>
  );
}
