"use client";

import { useSyncExternalStore } from "react";
import { applyTheme, themeValue, type ThemeMode } from "@/lib/theme";

// Переключатель темы: светлая / тёмная / авто (решение владельца: обе темы с ручным
// выбором). Выбор хранится в localStorage, default — авто (системная).
//
// Без JS кнопка не работает, но тема и не ломается: скрипт в layout ставит data-theme
// до отрисовки, а без него решает prefers-color-scheme из CSS. Чтение через
// useSyncExternalStore, а не setState в useEffect: серверная разметка всегда «авто»
// (getServerSnapshot), клиент подтягивает сохранённое без каскадного рендера.
//
// ⚠️ Правило темы — у ВЛАДЕЛЬЦА (`lib/theme.ts`): ключ хранилища, атрибут документа,
// разбор значения, применение и скрипт до первой отрисовки. Раньше ключ и атрибут были
// написаны словами здесь и в `app/(app)/layout.tsx`, и связаны были только этим словом:
// стоило переименовать ключ в одном месте — и тема перестала бы применяться при загрузке
// страницы, тихо и без единой ошибки.
//
// ⚠️ И настоящий дефект, который этим закрывается: ЧУЖАЯ вкладка меняла тему, а
// документ — нет. Обработчик «storage» только сбрасывал кэш, и кнопка меняла надпись на
// «Тема: тёмная», а страница оставалась светлой: интерфейс говорил одно, а показывал
// другое. Теперь значение из чужой вкладки применяется к документу тем же правилом
// (`applyTheme`), что и своя запись.

const LABEL: Record<ThemeMode, string> = {
  auto: "Тема: авто",
  light: "Тема: светлая",
  dark: "Тема: тёмная",
};
const NEXT: Record<ThemeMode, ThemeMode> = { auto: "light", light: "dark", dark: "auto" };

/**
 * Выбор темы — у ВЛАДЕЛЬЦА (`lib/theme.ts`).
 *
 * ⚠️ `onExternal` — не «побочный эффект чтения», а отдельное действие: значение живёт не
 * только в хранилище, но и в атрибуте документа, и чужая вкладка обязана применить его
 * так же, как своя запись.
 */
const theme = themeValue();

export default function ThemeSwitch() {
  const mode = useSyncExternalStore(theme.subscribe, theme.read, () => "auto" as ThemeMode);

  return (
    <button
      type="button"
      className="tb-theme"
      onClick={() => {
        const next = NEXT[mode];
        // Тема — на документе сразу, не дожидаясь React: иначе страница моргнёт.
        applyTheme(next);
        theme.write(next);
      }}
      title="Переключить тему: авто, светлая, тёмная"
    >
      {LABEL[mode]}
    </button>
  );
}
