import { NextResponse } from "next/server";
import { publishedOrgs } from "@/lib/org-cache";
import { searchOrgs, type OrgAnswer, type OrgSuggestion } from "@/lib/org-search";
import { limitedSite } from "@/lib/rate-limit";
import { CATEGORIES } from "@/lib/sites";
import { MAX_ORG_QUERY } from "@/lib/form-limits";

// Подсказки организаций для формы «предложить номер»: GET /api/orgs?q=…&category=…
//
// Отдельный путь, а не GET на /api/suggest: там POST «предложить», глагол другой, и две
// разные вещи под одним адресом — заготовка для будущей путаницы. Соседство с /api/search
// читается сразу: search — адреса, orgs — организации.
//
// Отдаём только опубликованное и только то, что и так лежит открыто на /nomera: название,
// категорию, телефоны и адрес. Телефоны нужны форме всерьёз — человек видит, что его номер у
// карточки уже есть, и не отправляет его. Адрес различает одноимённые («Фаворит» — два
// разных номера): человек выбирает глазами, а не гадает. Ни статуса, ни источника,
// ни владельца наружу.
//
// Запросы не логируются — та же дисциплина, что у /api/search.

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const url = new URL(request.url);
  // ⚠️ Длина запроса — общим правилом (`MAX_ORG_QUERY`, `lib/form-limits.ts`): сервер
  // обрезает запрос по этому числу, и число должно быть одно, а не написанное здесь.
  const q = (url.searchParams.get("q") ?? "").slice(0, MAX_ORG_QUERY);
  const cat = url.searchParams.get("category");
  const category = CATEGORIES.find((c) => c === cat);

  if (q.trim().length < 2) {
    const answer: OrgAnswer = { hits: [] };
    return NextResponse.json(answer, { headers: noStore });
  }

  // ⚠️ Отказ по лимиту — 429 с пометкой, а НЕ пустой список со статусом 200. Тихая пустота
  // ровно та ситуация, ради предотвращения которой подсказки и делаются: человек не увидел
  // «Стрелу» и завёл вторую. Клиент на 429 честно пишет «подсказки временно недоступны».
  // Ключ — ресурс, не клиент: адресов посетителей у приложения нет. 600 в минуту при
  // дебаунсе 180 мс держат десятки одновременно печатающих.
  if (limitedSite("orgs:query", 600)) {
    const answer: OrgAnswer = { hits: [], throttled: true };
    return NextResponse.json(answer, { status: 429, headers: noStore });
  }

  try {
    // ⚠️ Ответ — РОВНО то, что вернул модуль (`OrgSuggestion`, `lib/org-search.ts`), и
    // список полей при сборке ответа отсутствует намеренно.
    //
    // Список полей был ВТОРОЙ копией контракта «сервер ↔ браузер»: поле, забытое в нём,
    // уезжало бы к человеку молча, а TypeScript проверял бы список, а не форму, которую
    // человек видит. Оценка ранжирования (`score`) — служебная и в браузер не уходит:
    // её нет в возвращаемом типе, и вытащить её отсюда нечем.
    const hits: OrgSuggestion[] = searchOrgs(await publishedOrgs(), q, category);
    const answer: OrgAnswer = { hits };
    return NextResponse.json(answer, { headers: noStore });
  } catch {
    const answer: OrgAnswer = { hits: [], unavailable: true };
    return NextResponse.json(answer, { status: 503, headers: noStore });
  }
}
