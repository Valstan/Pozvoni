import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import PageHead from "@/components/PageHead";
import { resolveSite, siteCanonical } from "@/lib/sites";
import { telHref } from "@/lib/phone-key";

// Страница «О нас / Контакты» — мандат brain 2026-10-01: владелец согласился 01.10
// публиковать свои персональные данные, снят последний блокер (страница висела с 09.10).
//
// ⚠️ Состав полей — ровно восемь, дословно из канона
// (`ValentinPortfolio/web/content/site.ts`; подтверждён владельцем 02.08, приведён
// к каноническим формам 09.08 по D-017/D-018). Полей «для полноты» здесь не бывает:
// публикация неканонического поля хуже отсутствующей страницы. Гейт приёмки — curl с
// прода: 200, все восемь полей, ни одного вне набора.
//
// Телефон и почта — публичные каналы связи, а не секреты: серверов у сайта нет, формы
// отправлять некуда, поэтому лид приходит только по прямому каналу.

export async function generateMetadata(): Promise<Metadata> {
  // Canonical — свой адрес, а не корень: общий корневой canonical из layout
  // отправлял страницу в дубликат главной (вскрытие 2026-10-07).
  const site = resolveSite((await headers()).get("host"));
  const canonical = siteCanonical(site, "/kontakty");
  return {
    title: "О нас / Контакты — ПОЗВОНИ",
    description:
      "Кто делает „ПОЗВОНИ“ и как с ним связаться: телефон, почта, Telegram и GitHub. Публичная страница — сюда приходят требования об удалении данных.",
    ...(canonical ? { alternates: { canonical } } : null),
  };
}

interface ContactField {
  label: string;
  value: string;
  href?: string;
}

// Восемь полей канона. В href телефона — сырой номер (часть телефонов не наберётся
// с пробелами), в подписи — каноническая форма с пробелами.
//
// ⚠️ Ссылка «позвонить» строится правилом владельца (`telHref`, `lib/phone-key.ts`), а не
// строкой в этом файле: правило одно на продукт, и вторая копия разошлась бы с карточкой
// и кабинетом молча. Номер здесь настоящий, поэтому ссылка получится та же, что и раньше.
const CONTACTS: ContactField[] = [
  { label: "ФИО", value: "Валентин Савиных" },
  { label: "Должность", value: "Full-cycle разработчик" },
  { label: "Альт. имя", value: "@valstan" },
  { label: "Гео", value: "Кировская область и удалённо по России" },
  { label: "Telegram", value: "@VAL_STAN", href: "https://t.me/VAL_STAN" },
  { label: "Email", value: "valstan@valstan.ru", href: "mailto:valstan@valstan.ru" },
  { label: "GitHub", value: "https://github.com/Valstan", href: "https://github.com/Valstan" },
  { label: "Телефон", value: "+7 922 900-59-10", href: telHref("+7 922 900-59-10") ?? undefined },
];

export default function KontaktyPage() {
  return (
    <main className="page" id="main" tabIndex={-1}>
      <PageHead
        title="О нас / Контакты"
        sub="Кто делает „ПОЗВОНИ“ и как с ним связаться. Страница публичная: она нужна для требований об удалении данных и для тех, кому нужно позвонить человеку, а не форме."
      />

      <section>
        <h2>Как связаться</h2>
        <dl className="contacts">
          {CONTACTS.map((c) => (
            <div key={c.label} className="contacts-row">
              <dt>{c.label}</dt>
              <dd>
                {c.href ? (
                  <a
                    href={c.href}
                    rel={c.href.startsWith("http") ? "external" : undefined}
                  >
                    {c.value}
                  </a>
                ) : (
                  c.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section>
        <h2>Зачем эта страница</h2>
        <p>
          «ПОЗВОНИ» — справочник услуг Малмыжского района: такси, магазины, мастера,
          бригады и госучреждения, плюс модуль безопасности поездок. Сайт делает один
          человек, поэтому все контакты здесь — его собственные, а не компании.
        </p>
        <p>
          Телефон и почта — публичные каналы связи, а не секреты: серверов у сайта нет,
          формы отправлять некуда, поэтому лид приходит только по прямому каналу. Туда же
          приходят требования об удалении персональных данных — у сайта должен быть видимый
          адрес для таких обращений.
        </p>
        <p>
          Данные опубликованы с согласия владельца 01.10.2026. Состав полей — из канона,
          без добавлений: ни даты рождения, ни адреса, ни лишних телефонов.
        </p>
      </section>

      <footer className="page-footer">
        <p>
          Страница публичная и индексируется поисковиками. О том, что сайт хранит о
          посетителе, — <Link href="/dannye">Ваши данные</Link>.
        </p>
      </footer>
    </main>
  );
}
