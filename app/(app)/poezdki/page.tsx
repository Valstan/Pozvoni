import PageHead from "@/components/PageHead";
import type { Metadata } from "next";
import Link from "next/link";
import { currentUser } from "@/lib/session";
import { sharedWithUser } from "@/lib/track-share";
// ⚠️ Время на экране рисует ЧИТАТЕЛЬ (`components/ReaderTime.tsx`), а не сервер.
//
// Страница — серверный компонент, и время старта поездки печатала она сама, через
// `dateTimeRu` (`lib/format.ts`). А `toLocaleString` без указания пояса берёт пояс ТОЙ
// МАШИНЫ, на которой отрисовали: на боксе это Europe/Moscow, у человека в Малмыжском
// районе (Europe/Samara) — Europe/Samara. То есть одна и та же поездка показывалась
// разным временем: здесь — по Москве, на странице поездки (`components/TripView.tsx`) —
// по часам телефона. Человек читал «поездка · 07.12.26, 00:30», открывал поездку и читал
// «Началась в 01:30».
//
// Разбор — `docs/sessions/2026-12-07-maintenance-1449.md`; правило — `lib/format.ts`.
import ReaderTime from "@/components/ReaderTime";

// «Поездки знакомых» — трекер в приложении для вошедшего (решение владельца 2026-09-02,
// M0.A §8.8): кто однажды открыл ссылку, будучи вошедшим, дальше находит поездку здесь.
// Ключ доступа заново не нужен — доступ даёт сессия, привязанная к ссылке.

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Поездки знакомых — ПОЗВОНИ",
  robots: { index: false, follow: false },
};

const STATUS: Record<string, string> = {
  recording: "идёт",
  silent: "⚠️ тревога: данных нет",
  disclosed: "⚠️ маршрут раскрыт",
  finished: "завершена",
  abandoned: "оборвана",
};

export default async function PoezdkiPage() {
  const user = await currentUser();
  const trips = user ? await sharedWithUser(user.id) : [];

  return (
    <main className="page" id="main" tabIndex={-1}>
      <PageHead
        title="Поездки знакомых"
        sub="Поездки, ссылки на которые вам присылали. Откройте — увидите, идёт ли поездка, и маршрут, если он открыт."
      />

      {!user && (
        <p className="page-sub">
          Чтобы поездки собирались здесь,{" "}
          {/* роут отвечает редиректом на чужой хост — полная навигация, не <Link> */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/api/auth/oidc/start?next=%2Fpoezdki">войдите</a> и откройте присланную
          ссылку ещё раз.
        </p>
      )}

      {user && trips.length === 0 && (
        <p className="page-sub">Пока пусто. Откройте присланную ссылку — поездка появится здесь.</p>
      )}

      {trips.length > 0 && (
        <ul className="share-list">
          {trips.map((t) => (
            <li key={t.lookup}>
              <Link href={`/t/${t.lookup}`}>
                {t.label ?? "поездка"} · <ReaderTime iso={t.startedAt} kind="dateTime" />
              </Link>
              <span className="share-meta">{STATUS[t.status] ?? t.status}</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
