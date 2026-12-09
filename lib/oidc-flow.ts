// Состояние прохода входа между `start` и `callback`.
//
// Живёт в httpOnly-куке, а не в базе: проход длится секунды, а состояние нужно ровно
// тому браузеру, который его начал. Кука ограничена путём роутов входа, чтобы не
// ездить с каждым запросом к сайту.
//
// ⚠️ У КАЖДОГО ПРОХОДА СВОЯ КУКА, а имя её — по `state` прохода.
//
// Что было. Кука прохода была ОДНА на весь браузер: `oidc-flow`. Значит второй `/start`
// затирал `state` первого, а `callback` первого прохода сносил куку ЦЕЛИКОМ — и вторая
// попытка входа тоже оставалась без куки.
//
// Чем это обернулось. Человек открывает сайт в двух вкладках (или дважды жмёт «Войти»)
// и входит в обе. Проход первой вкладки теряется: её `callback` получает «Сеанс входа
// не найден или устарел. Начните вход заново.» — а это ЛОЖЬ, сеанс был, его затёрли.
// И хуже того: `callback` гасил куку целиком, то есть второй проход тоже остался без
// куки — оба входа падали, оба с ложным словом, и человек думал, что единый вход сломан.
//
// Теперь имя куки — сам `state` (`oidc-flow-<state>`): второй проход пишет ДРУГУЮ куку,
// и первый от этого не страдает. Гасится тоже только своя кука — чужой проход не теряет
// состояние.
//
// ⚠️ `state` приходит из адресной строки (от ЕСА), и имя куки строится из него —
// поэтому формат `state` проверяется, а имя собирается только из base64url. Иначе в имя
// куки можно было бы подсунуть что угодно (имя куки — это токен, а в токене separators
// быть не должно).

import { publicOrigin, randomToken } from "./oidc.ts";
import { safeNext } from "./safe-next.ts";

/**
 * Префикс куки прохода. ⚠️ Это ПРЕФИКС, а не имя: имя дописывает `state` прохода,
 * и потому у каждого прохода своя кука (см. `flowCookieName`).
 */
export const FLOW_COOKIE_PREFIX = "oidc-flow-";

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

/**
 * Формат `state` прохода: base64url (его выдаёт `randomToken`) — ровно те знаки, которые
 * допустимы в имени куки. Границы по длине — чтобы имя куки не вышло за пределы разумного.
 */
const STATE_RE = /^[A-Za-z0-9_-]{20,64}$/;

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

/**
 * Имя куки прохода — по его `state`.
 *
 * ⚠️ `null` — `state` не наш формат: имя куки строить не из чего, и подставлять чужое
 * значение в имя куки нельзя (имя куки — токен, а в токене разделителей быть не должно).
 *
 * Для СВОЕГО `state` (того, что породил `newFlow`) проверка всегда проходит: `state`
 * выдаёт `randomToken`, то есть base64url.
 */
export function flowCookieName(state: unknown): string | null {
  if (typeof state !== "string" || !STATE_RE.test(state)) return null;
  return `${FLOW_COOKIE_PREFIX}${state}`;
}

/**
 * Новый проход входа: `state`, `nonce`, PKCE-верификатор — и имя куки вместе с ними.
 *
 * ⚠️ Проход порождается здесь, а не в роуте: иначе роут сам собирал бы `state` и сам
 * догадывался бы, как его назвать. Имя куки приходит вместе с проходом и всегда годится
 * — `state` наш, base64url.
 */
export function newFlow(input: {
  mode: FlowState["mode"];
  userId?: number;
  next?: string | null;
}): { flow: FlowState; cookieName: string } {
  const flow: FlowState = {
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(48),
    mode: input.mode,
    userId: input.userId,
    next: safeNext(input.next),
  };
  const cookieName = flowCookieName(flow.state);
  // Свой `state` всегда base64url — ветка недостижима. Но молча упасть без причины
  // нельзя: пустой проход означал бы вход без проверки `state`.
  if (!cookieName) throw new Error("oidc: state прохода не годится для имени куки");
  return { flow, cookieName };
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
 * Проход по его `state` — из заголовка `Cookie`.
 *
 * ⚠️ Ищется ИМЕННО своя кука — по имени, названному этим `state`. Раньше кука была одна
 * на браузер, и второй проход затирал первый (см. шапку модуля).
 *
 * `null` — своего прохода нет: куки нет, значение битое, `state` чужой формы. Все три
 * случая означают одно и то же — «сеанса нет», и ответ одинаковый.
 */
export function readFlowCookie(
  cookieHeader: string | null | undefined,
  state: unknown,
): FlowState | null {
  const name = flowCookieName(state);
  if (!name) return null;
  const raw = (cookieHeader ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  return parseFlow(decodeFlowCookie(raw));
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
