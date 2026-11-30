// Состояние одного прохода входа между `start` и `callback`.
//
// Живёт в httpOnly-куке, а не в базе: проход длится секунды, а состояние нужно ровно
// тому браузеру, который его начал. Кука ограничена путём роутов входа, чтобы не
// ездить с каждым запросом к сайту.

import { publicOrigin } from "./oidc.ts";
import { safeNext } from "./safe-next.ts";

export const FLOW_COOKIE = "oidc-flow";

export interface FlowState {
  state: string;
  nonce: string;
  verifier: string;
  mode: "login" | "link";
  /** В режиме `link` — кому привязываем; в `callback` сверяется с живой сессией. */
  userId?: number;
  /** Куда вернуть после входа: только путь на этом же хосте. */
  next?: string;
}

/** Путь для возврата: относительный, без схемы и хоста — чтобы не стать открытым редиректом.
 *  Правило живёт в `lib/safe-next.ts`: там нет ни одного импорта, поэтому его можно
 *  проверять гейтом `check:authz` обычным node. */

const FLOW_TTL_SECONDS = 10 * 60;

// Префикс `__Host-` сюда не подходит: он требует `Path=/`, а кука прохода намеренно
// ограничена путём роутов входа. `Secure` — всегда, как и у сессии.
export function flowCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: publicOrigin(request).secure,
    path: "/api/auth/oidc",
    maxAge: FLOW_TTL_SECONDS,
  };
}

export function parseFlow(raw: string | undefined): FlowState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<FlowState>;
    if (
      typeof v.state !== "string" ||
      typeof v.nonce !== "string" ||
      typeof v.verifier !== "string" ||
      (v.mode !== "login" && v.mode !== "link")
    ) {
      return null;
    }
    return {
      state: v.state,
      nonce: v.nonce,
      verifier: v.verifier,
      mode: v.mode,
      userId: typeof v.userId === "number" ? v.userId : undefined,
      next: safeNext(v.next),
    };
  } catch {
    return null;
  }
}

/**
 * Значение куки прохода — без процентов.
 *
 * ⚠️ `decodeURIComponent` БРОСАЕТ `URIError` на битой последовательности (`%`, `%E0%A4%A`).
 * Куку прохода кладёт браузер, но значение может оказаться испорченным: обрезанным
 * заголовком, чужой кукой с тем же именем, ручной правкой. Прежде такая кука роняла весь
 * возврат из ЕСА необработанным исключением — человек видел «ошибка сервера» вместо
 * внятного «сеанс входа не найден, начните заново».
 *
 * Теперь битое значение — это «сеанса нет»: тот же отказ словами, без пятисотой.
 */
export function decodeFlowCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}
