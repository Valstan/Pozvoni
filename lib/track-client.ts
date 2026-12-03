// Клиентское состояние записи поездки: сессия, очередь точек и её доставка.
//
// ⚠️ Зачем отдельный модуль. Всё это лежало в компоненте `components/TripRecorder.tsx`
// вместе с браузерной обвязкой, и из-за этого три правила нельзя было ни увидеть, ни
// проверить:
//
//   • «очередь точек уходит пачками по пределу сервера»;
//   • «отправки идут по одной, а не одновременно»;
//   • «обращения к хранилищу не роняют запись».
//
// Первое и второе — правила доставки: от них зависит, дойдёт ли записанная точка до
// сервера. Третье — правило выживания: доступ к `localStorage` бросает исключение в
// приватном режиме и внутри встроенных браузеров (см. `lib/install-id.ts`), и бросок в
// неудачном месте прерывает действие человека на полпути.
//
// Модуль чист: ни базы, ни сети, ни React. Хранилище приходит снаружи (узкий интерфейс
// `Store`), отправка — тоже (колбэк). Поэтому всё это проверяется детерминированными
// сценариями без браузера — `scripts/check-client.mjs`.

import type { TrackPoint } from "./track-crypto.ts";
import { MAX_BATCH } from "./track-limits.ts";

/**
 * Сессия поездки на устройстве: чем поездка закрывается и куда досылаются точки.
 *
 * ⚠️ `nextSeq` — порядковый номер следующей точки. Он едет вместе с сессией в хранилище,
 * и потому переживает перезагрузку страницы: точки, записанные до перезагрузки, и точки
 * после неё не должны получить один и тот же номер.
 */
export type TripSession = {
  tripId: number;
  writeToken: string;
  startedAtMs: number;
  nextSeq: number;
};

/** Точка, ждущая отправки. */
export type QueuedPoint = { seq: number; point: TrackPoint };

/** Ключи хранилища — здесь, а не в компоненте: правило «где лежит очередь» одно. */
export const LS_SESSION = "taksi.trip.session";
export const LS_QUEUE = "taksi.trip.queue";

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

/**
 * Сессия поездки из хранилища.
 *
 * `null` — сессии нет (поездка не начата) либо значение нечитаемое. Нечитаемое значение
 * — это тоже «нет»: мусор в хранилище не должен превращаться в поездку без номера.
 */
export function loadSession(store: Store | null): TripSession | null {
  const raw = storeGet(store, LS_SESSION);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as TripSession | null;
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Сохранить сессию. `false` — не сохранилось (хранилище недоступно). */
export function saveSession(store: Store | null, session: TripSession): boolean {
  return storeSet(store, LS_SESSION, JSON.stringify(session));
}

/** Убрать сессию — поездка закрыта, продолжать её незачем. */
export function clearSession(store: Store | null): boolean {
  return storeRemove(store, LS_SESSION);
}

/**
 * Очередь точек из хранилища.
 *
 * ⚠️ Проверка на массив — не перестраховка, а исправление настоящей ошибки. Раньше
 * значение читалось как есть: `JSON.parse` любого мусора, и если это не массив, а
 * число или объект, то `queue.push(...)` на нём падал — то есть запись поездки
 * переставала работать целиком, а человек видел «нет связи». Теперь мусор — это пустая
 * очередь, а не поломка записи.
 */
export function loadQueue(store: Store | null): QueuedPoint[] {
  const raw = storeGet(store, LS_QUEUE);
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as QueuedPoint[] | null;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Сохранить очередь. `false` — не сохранилось (хранилище недоступно). */
export function saveQueue(store: Store | null, queue: QueuedPoint[]): boolean {
  return storeSet(store, LS_QUEUE, JSON.stringify(queue));
}

/** Что ушло и что осталось. */
export type Delivery = {
  /** Сколько точек принято сервером. */
  sent: number;
  /** Сколько осталось в очереди: связи не было. */
  left: number;
  /** Ушло ли всё. */
  complete: boolean;
};

/**
 * Отправить пачку точек. Бросок — связи нет, и очередь остаётся целой.
 */
export type BatchSender = (batch: QueuedPoint[]) => Promise<void>;

/**
 * Отправитель очереди: пачки идут по одной, и следующая ждёт предыдущую.
 *
 * ⚠️ Зачем очередь отправок, а не просто флаг «идёт отправка». Флаг отвечал на вопрос
 * «занята ли полка», и на этом вопрос он отвечал неправильно: вторая отправка видела
 * «занято» и УХОДИЛА, ничего не сделав, — а её точки оставались в очереди. Вместо этого
 * вторая отправка должна ЖДАТЬ первой и забрать то, что осталось.
 *
 * Это и есть гонка, из-за которой терялись точки: завершение поездки вызывало отправку,
 * видела «занято», вышла молча — и закрыло поездку под пачкой, которая ещё была в пути.
 * Сервер закрытую поездку не принимает, и пачка отклонялась навсегда.
 */
export type QueueRunner = {
  /**
   * Отправить накопленное.
   *
   * Ждёт текущую отправку (если она идёт), затем уводит всё, что накопилось, — несколькими
   * пачками по `max`. Отправленные точки убираются из `queue` на месте.
   */
  send(queue: QueuedPoint[]): Promise<Delivery>;
};

/**
 * Отправитель очереди.
 *
 * `max` — предел одной пачки. Он же предел сервера (`MAX_BATCH`, `lib/track-limits.ts`),
 * и число одно: своя копия разошлась бы с сервером молча, и клиент стал бы резать
 * очередь не так, как её принимают.
 */
export function createQueueRunner(send: BatchSender, max: number = MAX_BATCH): QueueRunner {
  // Хвост очереди отправок: следующая задача начинается после предыдущей.
  let tail: Promise<unknown> = Promise.resolve();

  return {
    send(queue: QueuedPoint[]): Promise<Delivery> {
      const job = tail.then(async (): Promise<Delivery> => {
        let sent = 0;
        while (queue.length > 0) {
          const batch = queue.slice(0, max);
          try {
            await send(batch);
          } catch {
            // Связи нет: очередь остаётся целой, ждёт следующей попытки. Отправленные
            // ранее точки при этом уже сняты — их сервер принял.
            return { sent, left: queue.length, complete: false };
          }
          queue.splice(0, batch.length);
          sent += batch.length;
        }
        return { sent, left: 0, complete: true };
      });
      // Хвост никогда не должен падать: иначе следующая отправка не запустится.
      tail = job.then(
        () => undefined,
        () => undefined,
      );
      return job;
    },
  };
}

/**
 * Закрыть поездку, не потеряв записанные точки.
 *
 * ⚠️ ПОРЯДОК ЗНАЧИМ: сначала уходит очередь, потом — закрытие. Наоборот получалось, что
 * поездка закрывается под точками, которые ещё не ушли: сервер закрытую поездку не
 * принимает («поездка уже закрыта»), и точки терялись навсегда — а человек на экране
 * видел «Поездка завершена» и счётчик точек, часть которых никто никогда не получил.
 *
 * Закрытие вызывается в любом случае — даже если доставка не удалась: «поездка закрыта,
 * потому что человек её закрыл» — это решение человека, а не следствие связи. Но честно
 * сказать про недоставленные точки должен вызывающий: модуль возвращает, что ушло.
 *
 * ⚠️ `closed` — дошло ли закрытие до сервера, и поле ОБЯЗАНО прочитать вызывающий. Не
 * «закрылась ли поездка», а «дошёл ли запрос»: обрыв связи оставляет поездку ОТКРОКОЙ на
 * сервере, её закроет регламент через шесть часов — и закрытая как `abandoned` поездка
 * раскрывает маршрут контакту (`docs/SHARING.md`). Раньше поле возвращалось, а читался
 * только `delivery`: провал закрытия оставался безгласным, и человек видел «поездка
 * завершена» при поездке, которая на сервере ещё шла.
 */
export async function deliverThenClose(
  queue: QueuedPoint[],
  runner: QueueRunner,
  close: () => Promise<void>,
): Promise<{ delivery: Delivery; closed: boolean }> {
  const delivery = await runner.send(queue);
  let closed = false;
  try {
    await close();
    closed = true;
  } catch {
    // Не дошло — закроет серверное автозакрытие. Молчание здесь то же, что и раньше.
    closed = false;
  }
  return { delivery, closed };
}
