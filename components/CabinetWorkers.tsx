"use client";

import { useState } from "react";
import type { WorkerStats } from "@/lib/ratings";
import type { CabinetAnswer } from "@/lib/cabinet-answer";
import { MAX_WORKER_NAME } from "@/lib/form-limits";
import { postJson } from "@/lib/client-post";
// ⚠️ Окно рейтинга — у владельца сроков (`lib/retention-limits.ts`): человек читает его на
// экране («оценкам за …»), и регламент считает голоса по тому же числу.
import { RATING_WINDOW_DAYS } from "@/lib/retention-limits";
import { daysText } from "@/lib/plural";

// Работники в кабинете (спринт 9): заводит и убирает сам бизнес. Имя — его слово и его
// ответственность; посетители работников не создают. Убрать — не удалить: голоса остаются
// в общем рейтинге, имя со страницы уходит.

export default function CabinetWorkers({ entryId, workers, avg, count }: {
  entryId: number; workers: WorkerStats[]; avg: number; count: number;
}) {
  const [list, setList] = useState(workers);
  const [name, setName] = useState("");
  const [note, setNote] = useState<string | null>(null);

  async function act(body: Record<string, unknown>) {
    // ⚠️ Сеть, разбор тела и причина отказа — общим правилом (`postJson`,
    // `lib/client-post.ts`). Раньше `fetch` бросал, исключение уходило из обработчика
    // нажатия (а вызывался он через `void`, то есть в никуда), и человек видел ровно
    // ничего: работник не добавлен, а интерфейс молчал. Отказ — это ответ, а не тишина.
    //
    // ⚠️ ФОРМА успеха — у владельца (`CabinetAnswer`, `lib/cabinet-answer.ts`), и она названа
    // ЗДЕСЬ, в вызове: `postJson<CabinetAnswer>`. Прежде здесь стояла своя копия формы
    // (`r.body as { worker?: WorkerStats }`) — приведение, по которому TypeScript проверял
    // ответ по КОПИИ, а не по той форме, что сервер шлёт на самом деле.
    const r = await postJson<CabinetAnswer>(
      "/api/cabinet",
      { ...body, id: entryId },
      { notOk: "не получилось" },
    );
    const j = r.body;
    if (!r.ok) {
      setNote(r.error);
      return null;
    }
    setNote(null);
    return j;
  }

  async function add() {
    const j = await act({ action: "worker_add", name });
    const w = j?.worker;
    // ⚠️ Функциональная форма: `list` из замыкания — снимок на момент нажатия, а ответ
    // приходит ПОСЛЕ сетевого запроса. Пока здесь стояло `setList([...list, …])`, два
    // действия подряд (добавить и убрать) затирали друг друга: второе опиралось на список,
    // каким он был ДО первого, — и интерфейс показывал не то, что в базе.
    if (w) {
      setList((prev) => [...prev, { ...w, avg: 0, count: 0 }]);
      setName("");
    }
  }

  async function remove(workerId: number) {
    const j = await act({ action: "worker_remove", workerId });
    // То же и здесь: убранный работник возвращался в список, если параллельно с ним
    // убрали другого — список правился по снимку, а не по актуальному состоянию.
    if (j) setList((prev) => prev.filter((w) => w.id !== workerId));
  }

  return (
    <div className="cab-workers">
      <p className="share-meta">
        Рейтинг: {count > 0 ? `★ ${avg.toFixed(1).replace(".", ",")} из 5 по ${count} оценкам за ${daysText(RATING_WINDOW_DAYS)}` : "оценок пока нет"}.
        Звёзды работникам входят в общий рейтинг.
      </p>
      {list.length > 0 && (
        <ul className="share-list">
          {list.map((w) => (
            <li key={w.id}>
              <span>{w.name}</span>
              <span className="share-meta">{w.count > 0 ? `★ ${w.avg.toFixed(1).replace(".", ",")} (${w.count})` : "оценок нет"}</span>
              <button className="share-revoke" type="button" onClick={() => void remove(w.id)}>убрать</button>
            </li>
          ))}
        </ul>
      )}
      <div className="rec-row">
        <input className="share-input" maxLength={MAX_WORKER_NAME} placeholder="водитель Василий" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="rec-btn" type="button" disabled={name.trim().length < 2} onClick={() => void add()}>Добавить работника</button>
      </div>
      <p className="share-meta">Имя работника вы вписываете сами и отвечаете за него; посетители смогут ставить ему звёзды.</p>
      {note && <p className="rec-error">{note}</p>}
    </div>
  );
}
