"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { installId } from "@/lib/install-id";
import { ORG_KEY, phoneKey } from "@/lib/phone-key";
import type { KarmaAnswer, KarmaCount } from "@/lib/karma";
// Чтение тела ответа и причина отказа — у владельца (`lib/answer.ts`): правило одно на
// продукт, и своя копия `r.json()` стояла здесь.
import { errorText, readAnswerBody } from "@/lib/answer";
import { pressVote, readKarmaAnswer, type KarmaTally, type KarmaVote, type KarmaView } from "@/lib/karma-client";
import { sharedValue } from "@/lib/browser-store";

// Плюс-минус у организации и у каждого номера (решение владельца 2026-09-10). Без входа:
// «пока чтобы плюсовали и минусовали без авторизации, чтобы начать жизнь сайта хотя бы».
//
// Своё нажатие показывается сразу, не дожидаясь сервера: голос — жест, а жест без отклика
// человек повторяет. Сервер отвечает итоговым состоянием, и если он не согласен, состояние
// откатывается к его слову: число на карточке общее, и врать в пользу оптимизма нельзя.
//
// ⚠️ ИТОГ НА КАРТОЧКЕ — СЕРВЕРНЫЙ. Правило живёт в `lib/karma-client.ts` и в этом компоненте
// его нет: виджет показывает то, что прислал сервер, и НЕ пересчитывает итог сам. Прежде он
// считал его сам — по памяти о своём голосе, — и стоило этой памяти разойтись с базой (обрыв
// связи в момент голосования, недоступное хранилище), на карточке оставался «+1», которого в
// базе нет. Разбор — `lib/karma-client.ts`.
//
// Повторное нажатие той же кнопки ОТЗЫВАЕТ голос. Без отзыва человек, ткнувший минус
// случайно, ничего исправить не может, и единственный доступный ему ход — уйти.

/**
 * Где помнится СВОЙ голос.
 *
 * Сервер знает его по псевдониму устройства, но спрашивать «а как я голосовал» на каждую
 * карточку списка — лишний запрос на каждую карточку. Между тем «то же устройство» и «тот
 * же localStorage» — одно и то же: `install_id`, которым голос подписан, лежит ровно там
 * же. Поэтому своё состояние помнит браузер, а сервер остаётся единственным источником
 * правды о СУММЕ. Почистили хранилище — подсветка потеряется, голос на сервере останется,
 * и следующее нажатие его отзовёт. Редко и не страшно.
 *
 * Читается через `useSyncExternalStore`, а не эффектом: у хука есть отдельный снимок для
 * сервера, где localStorage нет, — то есть расхождения разметки не возникает по построению,
 * и `setState` внутри эффекта не нужен.
 *
 * ⚠️ Правило «значение в хранилище, о котором знают вкладки» — у ВЛАДЕЛЬЦА (`sharedValue`,
 * `lib/browser-store.ts`). Здесь была своя копия: свои подписчики, свой `try/catch` и
 * БЕЗ подписки на чужие вкладки, — то есть голос, поставленный в соседней вкладке, здесь
 * не появлялся. И подписчики были общие на все карточки страницы, хотя значение у каждой
 * своё.
 */
const mineKey = (entryId: number, phone?: string) =>
  `taksi.karma.${entryId}.${phone ? phoneKey(phone) : ORG_KEY}`;

/**
 * Свой голос — разделяемое значение под ключом карточки (или номера).
 *
 * ⚠️ Экземпляр на ключ — у владельца: два виджета с одним ключом (например, карма одной
 * карточки в списке и в шапке) видят одно значение и будят друг друга. Своя копия на
 * виджет этого не умела.
 */
function useMine(entryId: number, phone?: string) {
  const key = mineKey(entryId, phone);
  return useMemo(
    () =>
      sharedValue<KarmaVote>({
        key,
        fallback: 0,
        parse: (raw) => {
          const v = Number(raw);
          return v === 1 || v === -1 ? v : 0;
        },
        serialize: (v) => (v === 0 ? null : String(v)),
      }),
    [key],
  );
}

export default function KarmaVote({
  entryId,
  phone,
  count,
  label,
}: {
  entryId: number;
  /** Пусто — голос за организацию целиком; иначе номер как он записан в карточке. */
  phone?: string;
  count?: KarmaCount;
  /** Подпись перед кнопками: нужна там, где рядом звёзды, чтобы не путать две шкалы. */
  label?: string;
}) {
  const mineStore = useMine(entryId, phone);
  const state = useSyncExternalStore(
    mineStore.subscribe,
    mineStore.read,
    () => 0 as const,
  );

  // Итог на карточке: с сервера (пришёл с отрисовки — см. `count`), дальше — из ответа на
  // голос. Виджет своего счёта не ведёт: см. шапку файла и `lib/karma-client.ts`.
  const [tally, setTally] = useState<KarmaTally>({ up: count?.up ?? 0, down: count?.down ?? 0 });
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(value: -1 | 1) {
    if (busy) return;
    setBusy(true);
    setNote(null);

    // Состояние ДО нажатия — и итог, и свой голос. Оно нужно для отката при отказе сервера
    // или обрыве связи.
    const before: KarmaView = { tally, mine: state };
    // Мгновенный отклик: жест не ждёт сеть. Это ДОГАДКА, а не итог — правда придёт от
    // сервера и заменит её.
    const shown = pressVote(before, value);
    setTally(shown.tally);
    mineStore.write(shown.mine);

    try {
      const r = await fetch("/api/karma", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entryId, phone, value, installId: installId() }),
      });
      // ⚠️ Тело ответа читается общим правилом (`readAnswerBody`, `lib/answer.ts`), а формой
      // ответа — формой владельца (`KarmaAnswer`, `lib/karma.ts`). Своя копия того и
      // другого стояла здесь: `await r.json()` разбирает тело-`null` без ошибки, и следующая
      // строка (`j.error`) бросала `TypeError` — а ловил её ВНЕШНИЙ `catch`, тот, что
      // различает «связь оборвалась». То есть сервер ОТВЕТИЛ отказом, а человек читал
      // «нет связи» — и причина отказа («Слишком часто — попробуйте позже») терялась.
      const body = await readAnswerBody<KarmaAnswer>(r);
      if (!r.ok) {
        setTally(before.tally);
        mineStore.write(before.mine);
        setNote(errorText(body) ?? "не принято");
        return;
      }
      // ⚠️ Сервер — источник правды: и про ИТОГ, и про голос человека.
      //
      // Итог от сервера, а не пересчитанный виджетом: только сервер считает строки
      // `crowd.karma`, и только он знает, что было с голосом до нажатия. Прежде виджет
      // считал итог сам, по памяти о своём голосе, — и после расхождения этой памяти с
      // базой на карточке оставался «+1», которого в базе нет.
      const answer = readKarmaAnswer(body);
      if (!answer) {
        // Ответа о карме нет — доверять нечему: отклик оставляем, но говорим честно.
        setNote("ответ сервера без итога — число на карточке может быть неточным");
        return;
      }
      setTally(answer.tally);
      // Память о своём голосе — по ответу сервера: так расхождение, накопленное обрывом
      // связи, затягивается само, и следующий голос считается от верного места.
      mineStore.write(answer.mine);
    } catch {
      setTally(before.tally);
      mineStore.write(before.mine);
      setNote("нет связи");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="karma">
      {label && <span className="karma-label">{label}</span>}
      <button
        type="button"
        className={state === 1 ? "karma-btn karma-on" : "karma-btn"}
        aria-pressed={state === 1}
        aria-label={phone ? `Хвалю номер ${phone}` : "Хвалю"}
        title={phone ? `Хвалю номер ${phone}` : "Хвалю службу: плюс — доволен, число — сумма голосов"}
        onClick={() => void send(1)}
      >
        +{tally.up > 0 && <span className="karma-n">{tally.up}</span>}
      </button>
      <button
        type="button"
        className={state === -1 ? "karma-btn karma-off karma-on" : "karma-btn karma-off"}
        aria-pressed={state === -1}
        aria-label={phone ? `Жалуюсь на номер ${phone}` : "Жалуюсь"}
        title={phone ? `Жалуюсь на номер ${phone}` : "Жалуюсь на службу: минус — недоволен, число — сумма голосов"}
        onClick={() => void send(-1)}
      >
        −{tally.down > 0 && <span className="karma-n">{tally.down}</span>}
      </button>
      {note && <span className="rec-error">{note}</span>}
    </span>
  );
}
