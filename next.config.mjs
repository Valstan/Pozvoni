import { withPayload } from "@payloadcms/next/withPayload";
import { DEFAULT_ISSUER } from "./lib/esa-issuer.mjs";
import { METRIKA_HOST } from "./lib/metrika-host.mjs";

// Счётчик Метрики — единственный сторонний хост, которому политика разрешает грузиться.
// ⚠️ Хост берётся у ВЛАДЕЛЬЦА (`lib/metrika-host.mjs`), а не пишется строкой здесь: этот
// конфиг читает сборщик обычным node, а `lib/*.ts` собирается TypeScript'ом — общим у них
// может быть только `.mjs` (то же, что с `DEFAULT_ISSUER`).
//
// Раньше копия была здесь, в `lib/metrika.ts` и прямо в теге скрипта на странице, а гейт
// сверял ТОЛЬКО две из них текстом. Теперь копия одна, а гейт проверяет структуру:
// `scripts/check-assets.mjs`.
// В режиме разработки React использует eval() для восстановления стека ошибок.
// В сборке этого нет, поэтому послабление действует только на dev-стенде и в прод
// не уезжает.
const dev = process.env.NODE_ENV === "development";
const scriptSrc = dev
  ? `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${METRIKA_HOST}`
  : `script-src 'self' 'unsafe-inline' ${METRIKA_HOST}`;

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  // Прод-бокс маленький: собрать на нём Next-приложение не выйдет — процесс ловит OOM,
  // а swap на контейнерном VPS не включается (G20). Поэтому сборка идёт в CI, а на
  // сервер уезжает standalone-рантайм на полторы-три сотни мегабайт.
  output: "standalone",

  // Адресный справочник читается с диска в рантайме (lib/addresses.ts). В standalone
  // попадает только то, что трассировщик увидел в импортах, а этот файл читается по
  // пути — без явного включения поиск на проде отвечал бы «адрес не найден» на всё.
  outputFileTracingIncludes: {
    "/api/search": ["./data/addresses.json"],
  },

  // Обратная сторона той же трассировки. `payload.config.ts` задаёт
  // `typescript.outputFile` как `path.resolve(dirname, "payload-types.ts")`, а `dirname`
  // выводится из `import.meta.url` — в собранном чанке это значение статически не
  // вычисляется, и трассировщик берёт вместо файла маску `**/payload-types.ts` по всему
  // проекту. Маска ловила копию из лежащего рядом `release/` (прошлый пакет), та уезжала
  // в `.next/standalone/release/`, а `npm run package` копировал standalone обратно в
  // `release/` — и вложенность росла с каждой сборкой, до восьми уровней к 2026-09-19.
  //
  // Исключаем ровно `release/`. `.next/` сюда добавлять НЕЛЬЗЯ, хотя соблазн есть: пути в
  // `*.nft.json` отсчитываются от каталога страницы внутри `.next/server/...`, и маска
  // `./.next/**` вычистила бы из трассы настоящие чанки — пакет молча собрался бы
  // нерабочим.
  //
  // Проверено контрольным прогоном 2026-09-19 (Windows, Next 16.3.5): без этой строки в
  // `.next/standalone` появляется `release/release/`, с ней трасса чистая. Перепроверено
  // 2026-11-19 на Next 16.4.6 (апгрейд ради RCE, см. docs/sessions/2026-11-19-next-16-4-6-rce.md):
  // трассировка ведёт себя так же, вложенного `release/` в пакете нет. Рядом стоят ещё
  // два слоя на случай, если исключение перестанет срабатывать: `scripts/clean-release.mjs`
  // (шаг `prebuild`) не оставляет прошлый пакет на диске, а `scripts/package-release.mjs`
  // падает, если вложенный пакет всё же собрался.
  outputFileTracingExcludes: {
    "**/*": ["./release/**"],
  },

  // Стенд этапа A закрыт снаружи, но заголовки ставим с первого дня: их отсутствие
  // потом не замечают. Разбор — docs/PRIVACY_GEODATA_DESIGN.md §6.4.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Ни один сторонний хост не должен требоваться для РАБОТЫ страницы: тайлы,
          // шрифты и спрайты лежат у нас. Политика это фиксирует, а не надеется на
          // дисциплину — нарушение станет видно как ошибка в консоли.
          //
          // ⚠️ С 2026-09-10 в политике ровно одно исключение — `mc.yandex.ru`, счётчик
          // Метрики (решение владельца 09.09, мандат brain). Слово «работы» в правиле выше
          // теперь несёт вес: без счётчика сайт работает целиком, он ничего не рисует и
          // ничего не грузит для человека. Но IP посетителя он получает — тот самый IP,
          // который приложение намеренно не читает. Разбор и выключатель —
          // `lib/metrika.ts`, следствие для человека — на `/dannye`.
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              // Метрика умеет досылать данные пикселем, когда fetch недоступен.
              `img-src 'self' data: blob: ${METRIKA_HOST}`,
              "worker-src 'self' blob:",
              scriptSrc,
              "style-src 'self' 'unsafe-inline'",
              `connect-src 'self' ${METRIKA_HOST}`,
              "font-src 'self'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              // Хост ЕСА здесь — ради выхода: `form-action` проверяет не только адрес
              // формы, но и адрес редиректа после отправки, а форма «выйти» уводит на
              // `end_session` единого входа (app/(app)/api/auth/logout). Без этого браузер
              // молча оборвал бы последний шаг выхода.
              //
              // ⚠️ Значение фиксируется на СБОРКЕ (Next кладёт заголовки в манифест
              // маршрутов), поэтому берётся константа, а не `OIDC_ISSUER` из env бокса:
              // переменную здесь прочитал бы CI, а не прод. Переопределят issuer — править
              // и эту строку.
              `form-action 'self' ${DEFAULT_ISSUER}`,
            ].join("; "),
          },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          // HSTS: год, без includeSubDomains (домены соседей на зоне вмалмыже.рф
          // не под нашим контролем; brain 2026-09-14 class #310).
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
        ],
      },
      {
        // Страница поездки по ссылке (M0.A §6.4): не кэшировать, не индексировать.
        // Referrer-Policy: no-referrer стоит глобально выше — фрагмент с ключом и так не
        // уходит, но и путь с lookup не должен утекать по ссылкам со страницы.
        source: "/t/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
      {
        // Вырезка карты и глифы неизменны между пересборками — их можно кэшировать
        // надолго. Обновляются они примерно раз в год вместе с выгрузкой OSM.
        source: "/map/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default withPayload(nextConfig);
