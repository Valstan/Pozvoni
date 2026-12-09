import type { MetadataRoute } from "next";
// ⚠️ Канонический адрес — у ВЛАДЕЛЬЦА (`siteCanonical`, `lib/sites.ts`). Прежде адрес
// страницы собирался здесь руками (`https://${site.host}${path}`), и ещё в двух местах
// проекта: правило «канонический адрес собирается руками» жило в трёх копиях, а правка
// одной ничего не сказала бы остальным.
import { SITES, siteCanonical } from "@/lib/sites";

// Sitemap для публичных страниц — рекомендация Яндекс Вебмастера.
// Страницы с личными данными (/zapis, /poezdki, /kabinet, /t/*, /admin, /api/*)
// в sitemap не входят: они либо запрещены в robots.txt, либо имеют свой noindex.
//
// Публичные страницы, которые должны быть в индексе:
//   /           — главная (карта, витрина полок, быстрый набор)
//   /nomera     — справочник номеров
//   /dannye     — уведомление о данных
//   /pravila    — правила комментариев
//   /kontakty   — контакты владельца (публичные каналы связи, мандат brain 2026-10-01)
//
// Страницы без контента для поисковика (/zapis, /poezdki, /kabinet) не включены:
// они либо требуют входа, либо показывают 404 для гостя.

const PUBLIC_PATHS = ["/", "/nomera", "/dannye", "/pravila", "/kontakty"];

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date();

  const urls: MetadataRoute.Sitemap = [];

  for (const site of SITES) {
    for (const path of PUBLIC_PATHS) {
      // ⚠️ Незаведённый домен канонического адреса не имеет — и в карту сайта он не
      // попадает. Раньше здесь стояла своя проверка `if (!site.live) continue;`, то есть
      // правило «адрес есть только у живого» было написано в двух местах.
      const url = siteCanonical(site, path);
      if (!url) continue;

      urls.push({
        url,
        lastModified,
        changeFrequency: path === "/" ? "daily" : "weekly",
        priority: path === "/" ? 1.0 : 0.8,
      });
    }
  }

  return urls;
}