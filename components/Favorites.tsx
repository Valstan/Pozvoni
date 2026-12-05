"use client";

import { useSyncExternalStore } from "react";
import { telHref } from "@/lib/phone-key";
import { sharedValue } from "@/lib/browser-store";

// Избранное (B4): звезда на карточке и секция «Моё» на /nomera.
//
// Только localStorage этого устройства — ни аккаунта, ни сервера, ни персональных данных
// (нечего хранить по 152-ФЗ: список лежит у человека в браузере, а не у нас в базе).
// Без JS звёзд нет, но справочник работает целиком: деградация честная, а не молчаливая.
//
// Синхронизация звезды и секции — через useSyncExternalStore: серверная разметка всегда
// «не в избранном», клиент подтягивает сохранённое без каскадного рендера (тот же приём,
// что в ThemeSwitch — линтер setState в эффекте не пропускает).

const KEY = "pozvoni-fav";

/**
 * Список избранного — разделяемое значение, у ВЛАДЕЛЬЦА (`sharedValue`,
 * `lib/browser-store.ts`).
 *
 * ⚠️ Что было. Правило «значение в хранилище: кэш, своя запись будит своих, чужая
 * вкладка будит тоже» было написано здесь своей копией — и ещё по одной в
 * `components/ThemeSwitch.tsx` и `components/KarmaVote.tsx`, — и разъезжалось: обработчик
 * «storage» сбрасывал кэш на ЛЮБОЕ изменение ЛЮБОГО ключа в ЛЮБОЙ вкладке.
 *
 * ⚠️ И ещё одна вещь, которую стоит помнить: своя запись НЕ сбрасывает кэш. Раньше здесь
 * стоял свой `CustomEvent` («pozvoni-fav»), и его слушал тот же обработчик, что и нативное
 * событие «storage» для чужой вкладки. Событие синхронное, и обработчик ставил
 * `cache = null` — то есть СОБСТВЕННАЯ запись стирала кэш, который сама же только что
 * заполнила, и заново уведомляла подписчиков.
 *
 * Чем это обернулось. `readIds` — это снимок (`getSnapshot`) у `useSyncExternalStore`, а
 * React требует, чтобы снимок был КЭШИРОВАН: иначе он считает, что значение сменилось,
 * и перерисовывает компонент (в разработке — с предупреждением «The result of getSnapshot
 * should be cached to avoid an infinite loop»). После переключения звезды кэш был пуст,
 * и каждый вызов `readIds` отдавал НОВЫЙ массив.
 *
 * Свой `CustomEvent` не нужен был никогда: его слушал только этот же обработчик, а
 * остальные подписчики той же вкладки получают уведомление напрямую.
 */
const favorites = sharedValue<number[]>({
  key: KEY,
  fallback: [],
  parse: (raw) => {
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed)
        ? [...new Set(parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v)))]
        : [];
    } catch {
      // Мусор в хранилище — это пустой список, а не падение отрисовки.
      return [];
    }
  },
  serialize: (ids) => (ids.length === 0 ? null : JSON.stringify(ids)),
});

/** Снимок для серверной разметки: сервер всегда рисует «не в избранном». */
const NO_IDS: number[] = [];

function toggle(id: number) {
  const ids = favorites.read();
  favorites.write(ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id]);
}

/** Звезда на карточке. Сервер всегда рисует «не в избранном» — клиент поправляет. */
export function FavoriteStar({ id }: { id: number }) {
  const ids = useSyncExternalStore(favorites.subscribe, favorites.read, () => NO_IDS);
  const on = ids.includes(id);
  return (
    <button
      type="button"
      className={on ? "fav-star is-on" : "fav-star"}
      aria-pressed={on}
      aria-label={on ? "Убрать из избранного" : "В избранное"}
      title={on ? "Убрать из избранного" : "В избранное"}
      onClick={() => toggle(id)}
    >
      {on ? "★" : "☆"}
    </button>
  );
}

export type FavItem = { id: number; name: string; phones: string[] };

/** Секция «Моё»: быстрый звонок по избранному. Пусто — секции нет вовсе. */
export function FavoritesBar({ items }: { items: FavItem[] }) {
  const ids = useSyncExternalStore(favorites.subscribe, favorites.read, () => NO_IDS);
  if (ids.length === 0) return null;
  const mine = items.filter((it) => ids.includes(it.id));
  if (mine.length === 0) return null;
  return (
    <section className="favs" aria-label="Избранное">
      <h2 className="favs-title">Моё · {mine.length}</h2>
      <ul className="favs-list">
        {mine.map((it) => (
          <li key={it.id} className="favs-row">
            <span className="favs-name">{it.name}</span>
            {it.phones.map((p) => {
              // ⚠️ Ссылка «позвонить» — только у настоящего номера. Поле карточки без цифр
              // («по договору») номером не является: звонить в него некуда, и ссылка вела бы
              // в пустоту. Признак и ссылка — от владельца (`lib/phone-key.ts`).
              const href = telHref(p);
              return href ? (
                <a key={p} className="dir-phone" href={href}>
                  {p}
                </a>
              ) : (
                <span key={p} className="dir-phone dir-phone-note">
                  {p}
                </span>
              );
            })}
          </li>
        ))}
      </ul>
    </section>
  );
}
