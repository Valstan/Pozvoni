// Хранилище браузера — ОДИН экземпляр правила на продукт.
//
// ⚠️ Что здесь и почему. Правило «как обращаться к хранилищу» было написано в ШЕСТИ
// местах и в шести видах:
//
//   • `lib/track-client.ts` — узкий интерфейс `Store` и безопасные `storeGet`/`storeSet`/
//     `storeRemove` (запись поездки);
//   • `lib/install-id.ts` — свой `try/catch` вокруг `localStorage`;
//   • `components/Favorites.tsx` — свой кэш, свои подписчики, свой `try/catch`;
//   • `components/ThemeSwitch.tsx` — свой кэш, свои подписчики, свой `try/catch`;
//   • `components/KarmaVote.tsx` — свои подписчики, свой `try/catch`;
//   • `components/EntryComments.tsx` — свой `try/catch`.
//
// Поведение у них было одно, а правка одной копии ничего не сказала бы остальным —
// ровно тот класс, который линза называет «правка в одном месте ломает другой, а по
// diff'у это не видно». И разъезд был уже: у кармы не было КЭША, у избранного и темы
// кэш был, подписка на чужую вкладку была у избранного и темы и НЕ БЫЛА у кармы, а
// обработчик «storage» не смотрел на ключ — то есть любое изменение ЛЮБОГО ключа
// хранилища в любой вкладке сбрасывало кэш и будило всех подписчиков.
//
// ⚠️ Чем это грозит. Ключи хранилища задаёт клиент, а подписчиков много: на `/nomera`
// звезда рисуется у каждой карточки, и каждая подписывалась на своё событие «storage».
// Значит голос по карме в соседней вкладке (ключ `taksi.karma.…`) сбрасывал кэш
// избранного и перерисовывал ВСЕ звёзды страницы — а список избранного к тому моменту
// ещё и менялся на экране.
//
// ⚠️ И второе, что важнее. Тема — это значение, которое живёт в ДВУХ местах: в
// хранилище и в атрибуте `data-theme` на `<html>`. Своя запись применяла тему к
// документу, а ЧУЖАЯ вкладка — нет: обработчик «storage» только сбрасывал кэш. То
// есть человек переключал тему в одной вкладке, а в другой надпись кнопки менялась на
// «Тема: тёмная» — а страница оставалась светлой. Интерфейс говорил одно, а показывал
// другое: ровно тот класс отказов, который проект называет «интерфейс врал человеку».
//
// Теперь правило одно и у владельца:
//
//   • доступ — `browserStore`/`storeGet`/`storeSet`/`storeRemove`: доступ к хранилищу
//     не роняет действие человека (приватный режим, запрет хранилища, серверный рендер);
//   • значение, разделяемое между вкладками, — `sharedValue`: кэш, своя запись будит
//     подписчиков, чужая вкладка («storage») сбрасывает кэш и будит их же — и только
//     по СВОЕМУ ключу.
//
// Модуль чист: ни базы, ни сети, ни React, ни `window` на верхнем уровне. Поэтому его
// можно звать и из клиентского компонента, и из серверного (там `browserStore()` вернёт
// `null`), и из гейта (`scripts/check-client.mjs`) — обычным node.

/**
 * Хранилище браузера — узкий интерфейс, а не `Storage`.
 *
 * ⚠️ Зачем узкий: обращение к самому `window.localStorage` бросает `SecurityError`, когда
 * браузер запретил хранилище для сайта. Если бы модуль ходил в `window.localStorage`
 * сам, это правило нельзя было бы проверить без браузера. С интерфейсом проверка
 * подставляет хранилище, которое бросает, — и видит, что запись не падает.
 */
export type Store = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/**
 * Хранилище браузера — или `null`, если его нет.
 *
 * `null` — три разные причины, и все они означают одно и то же: писать некуда, работаем
 * в памяти. Доступа нет на серверном рендере, доступа нет в приватном режиме, доступа
 * нет при запрете хранилища.
 */
export function browserStore(): Store | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    // Доступ к свойству сам по себе бросает — это и есть «хранилище запрещено».
    return null;
  }
}

/** Прочитать из хранилища. Бросок — «ничего нет», а не падение. */
export function storeGet(store: Store | null, key: string): string | null {
  try {
    return store ? store.getItem(key) : null;
  } catch {
    return null;
  }
}

/** Записать в хранилище. `false` — не записалось (приватный режим, переполнение). */
export function storeSet(store: Store | null, key: string, value: string): boolean {
  try {
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Убрать из хранилища. `false` — хранилище недоступно. */
export function storeRemove(store: Store | null, key: string): boolean {
  try {
    if (!store) return false;
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// --- значение, разделяемое между вкладками --------------------------------------------

/**
 * Значение в хранилище браузера, о котором знают все вкладки этого сайта.
 *
 * ⚠️ Три свойства, и все три — правило, а не украшение:
 *
 *   • `read` отдаёт КЭШИРОВАННОЕ значение: `useSyncExternalStore` требует, чтобы снимок
 *     был стабильным, иначе React считает, что значение сменилось, и перерисовывает
 *     компонент (в разработке — с предупреждением «The result of getSnapshot should be
 *     cached to avoid an infinite loop»);
 *   • `write` обновляет кэш, пишет в хранилище и будит подписчиков — СВОЯ запись;
 *   • `subscribe` следит и за чужими вкладками: событие «storage» приходит из другой
 *     вкладки того же сайта, и тогда кэш сбрасывается, значение перечитывается, а
 *     подписчики будится.
 */
export type SharedValue<T> = {
  /** Текущее значение — из кэша, а из хранилища — при первом чтении. */
  read: () => T;
  /** Записать значение: кэш, хранилище, подписчики. */
  write: (value: T) => void;
  /** Подписаться на изменения — свои и чужие вкладки. */
  subscribe: (notify: () => void) => () => void;
};

/** Настройки разделяемого значения. */
export type SharedValueOptions<T> = {
  /** Ключ в хранилище. Один ключ — одно значение и один набор подписчиков. */
  key: string;
  /** Значение, когда в хранилище ничего нет или там мусор. */
  fallback: T;
  /**
   * Разбор сохранённого значения.
   *
   * ⚠️ Мусор в хранилище — это `fallback`, а не исключение: правило «что читаем» не
   * должно ронять отрисовку. Владелец всё равно может бросить — тогда владелец сам
   * поймает и отдаст `fallback`.
   */
  parse: (raw: string | null) => T;
  /** Как значение пишется в хранилище. `null` — ключ снимается. */
  serialize: (value: T) => string | null;
  /**
   * Что делать, когда значение изменилось в ЧУЖОЙ вкладке.
   *
   * ⚠️ Это отдельное действие, а не «побочный эффект чтения»: значение может жить не
   * только в хранилище (тема — ещё и в атрибуте документа), и чужая вкладка обязана
   * применить его так же, как своя.
   */
  onExternal?: (value: T) => void;
  /** Хранилище; по умолчанию — браузерное. */
  store?: Store | null;
  /**
   * Источник «значение изменилось в другой вкладке».
   *
   * ⚠️ По умолчанию — браузерное событие «storage». Подменяется в гейте: правило
   * проверяется без браузера, и для этого нужен способ сказать «вот, изменилось».
   */
  foreign?: (handler: (key: string) => void) => () => void;
};

/**
 * Подписчики на «изменилось в другой вкладке».
 *
 * ⚠️ Один обработчик браузерного события на всё приложение, а не по одному на
 * подписчика: на `/nomera` звезда рисуется у каждой карточки, и слушатель на каждый
 * из них — это десятки обработчиков на одно событие.
 */
const foreignHandlers = new Set<(key: string) => void>();
let foreignListener: ((event: StorageEvent) => void) | null = null;

/**
 * Событие «storage» — один на всё приложение.
 *
 * ⚠️ Ключ события — это ключ ИЗМЕНИВШЕГОСЯ значения, а не «что-то изменилось».
 * Пустой ключ — «хранилище очистили целиком», и тогда задевает любой ключ.
 */
function bindForeign(): void {
  if (foreignListener || typeof window === "undefined") return;
  const listener = (event: StorageEvent): void => {
    const changed = event.key ?? "";
    for (const handler of [...foreignHandlers]) handler(changed);
  };
  foreignListener = listener;
  window.addEventListener("storage", listener);
}

/** Подписка на изменения из чужих вкладок — по ключу. */
function subscribeForeign(handler: (key: string) => void): () => void {
  bindForeign();
  foreignHandlers.add(handler);
  return () => {
    foreignHandlers.delete(handler);
    // Слушателей не осталось — снимаем и браузерный: иначе он живёт вечно.
    if (foreignHandlers.size === 0 && foreignListener && typeof window !== "undefined") {
      window.removeEventListener("storage", foreignListener);
      foreignListener = null;
    }
  };
}

/**
 * Значения по ключу: один ключ — один экземпляр и один набор подписчиков.
 *
 * ⚠️ Зачем реестр. Два виджета с ОДНИМ ключом на одной странице (например, карма одной
 * карточки в списке и в шапке) должны видеть одно и то же значение и будить друг друга.
 * Без реестра у каждого виджета был бы свой экземпляр: запись одного не дошла бы до
 * второго, и подсветка своего голоса в одном месте обновилась бы, а в другом — нет.
 */
const registry = new Map<string, SharedValue<unknown>>();

/**
 * Разделяемое значение — у владельца.
 *
 * ⚠️ Что здесь. Правило «значение, о котором знают все вкладки» было написано в трёх
 * местах (`Favorites`, `ThemeSwitch`, `KarmaVote`) и в трёх видах: кэш был у двух, подписка
 * на чужую вкладку — у двух, обработчик «storage» сбрасывал кэш на ЛЮБОЕ изменение
 * хранилища. Теперь правило одно, и оно описано здесь целиком.
 *
 * ⚠️ Экземпляр на ключ: `sharedValue` с одним и тем же ключом отдаёт ОДИН и тот же
 * объект, сколько бы его ни звали.
 */
export function sharedValue<T>(options: SharedValueOptions<T>): SharedValue<T> {
  const existing = registry.get(options.key);
  if (existing) return existing as SharedValue<T>;

  const { key, fallback, parse, serialize, onExternal } = options;
  const listeners = new Set<() => void>();
  // Кэш — обёртка, а не само значение: `null` и `undefined` — законные значения.
  let cached: { value: T } | null = null;
  let offForeign: (() => void) | null = null;

  const store = (): Store | null =>
    options.store !== undefined ? options.store : browserStore();

  const safeParse = (raw: string | null): T => {
    try {
      return parse(raw);
    } catch {
      // Мусор в хранилище — это значение по умолчанию, а не падение отрисовки.
      return fallback;
    }
  };

  const read = (): T => {
    if (cached) return cached.value;
    const value = safeParse(storeGet(store(), key));
    cached = { value };
    return value;
  };

  const write = (value: T): void => {
    // Кэш — ДО записи и ДО уведомления: подписчик перечитывает значение уже новое.
    cached = { value };
    const raw = serialize(value);
    if (raw === null) storeRemove(store(), key);
    else storeSet(store(), key, raw);
    for (const notify of [...listeners]) notify();
  };

  const subscribe = (notify: () => void): (() => void) => {
    listeners.add(notify);
    // Обработчик чужой вкладки — один на значение, а не по одному на подписчика.
    if (!offForeign) {
      const foreign = options.foreign ?? subscribeForeign;
      offForeign = foreign((changed) => {
        // Своё значение — только свой ключ. Пустой ключ — «очистили хранилище целиком».
        if (changed !== key && changed !== "") return;
        const value = safeParse(storeGet(store(), key));
        cached = { value };
        onExternal?.(value);
        for (const listener of [...listeners]) listener();
      });
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size === 0 && offForeign) {
        offForeign();
        offForeign = null;
      }
    };
  };

  const value: SharedValue<T> = { read, write, subscribe };
  registry.set(key, value as SharedValue<unknown>);
  return value;
}
