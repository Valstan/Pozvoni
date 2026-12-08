import PageHead from "@/components/PageHead";
import type { Metadata } from "next";
import Link from "next/link";
import { currentUser } from "@/lib/session";
import { payloadInstance } from "@/lib/payload-instance";
import { marketReady, myClaims, ownedEntries, pendingClaims, requestsForOwner } from "@/lib/market";
import CabinetOwner from "@/components/CabinetOwner";
import CabinetStaff from "@/components/CabinetStaff";
import CabinetComments from "@/components/CabinetComments";
import { ratingsReady, ratingStats, type RatingStats } from "@/lib/ratings";
import { entryEditsReady, pendingEntryEdits, type EntryEdit } from "@/lib/entry-edits";
import {
  commentsForOwner,
  commentsReady,
  pendingComments,
  type ModerationRow,
} from "@/lib/comments";
// ⚠️ Срок жизни скрытого комментария — у владельца сроков (`lib/retention-limits.ts`): его
// называет человек в кабинете, и регламент гасит скрытое по тому же числу.
import { HIDDEN_RETENTION_DAYS } from "@/lib/retention-limits";
// ⚠️ Слова причины отказа — у ВЛАДЕЛЬЦА (`lib/refusal-reasons.ts`). Здесь они были второй
// копией: страница показывала «Кабинеты пока недоступны.», и сервер отвечал теми же
// словами, — то есть одна причина жила в двух местах, и правка одного места ничего не
// говорила другому.
import { CABINET_UNAVAILABLE } from "@/lib/refusal-reasons";

// Кабинет (спринт 8). Одна страница, два лица по роли:
//  - бизнес (владелец записи): своя карточка, вызовы с адресом и (с 2026-09-10) все
//    комментарии о ней — с правом потребовать удаления;
//  - персонал: заявки «это мой бизнес», новые номера к организациям и комментарии на
//    проверке.
// Посетитель без карточек видит, как её получить.

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Кабинет — ПОЗВОНИ",
  robots: { index: false, follow: false },
};

export default async function KabinetPage() {
  const user = await currentUser();
  const ready = await marketReady();

  let owned: Awaited<ReturnType<typeof ownedEntries>> = [];
  let requests: Awaited<ReturnType<typeof requestsForOwner>> = [];
  let claims: Awaited<ReturnType<typeof pendingClaims>> = [];
  let edits: EntryEdit[] = [];
  let staffComments: ModerationRow[] = [];
  let ownerComments: ModerationRow[] = [];
  let pendingMine = 0;
  let ratings = new Map<number, RatingStats>();
  if (user && ready) {
    const payload = await payloadInstance();
    // Свои гейты готовности у очереди номеров и у комментариев: страница не должна
    // зависеть от того, доехала ли каждая миграция.
    const cReady = await commentsReady();
    owned = await ownedEntries(payload, user.id);
    if (owned.length && (await ratingsReady())) ratings = await ratingStats(owned.map((e) => e.id));
    if (owned.length && cReady) ownerComments = await commentsForOwner(payload, owned.map((e) => e.id));
    requests = await requestsForOwner(payload, user.id);
    pendingMine = [...(await myClaims(user.id)).values()].filter((s) => s === 0).length;
    if (user.role === "superadmin") {
      claims = await pendingClaims(payload);
      if (await entryEditsReady()) edits = await pendingEntryEdits(payload);
      if (cReady) staffComments = await pendingComments(payload);
    }
  }

  return (
    <main className="page" id="main" tabIndex={-1}>
      <PageHead title="Кабинет" />

      {!user && (
        <p className="page-sub">
          Кабинет бизнеса — для тех, кто ведёт свою карточку в справочнике.{" "}
          {/* роут отвечает редиректом на чужой хост — полная навигация, не <Link> */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/api/auth/oidc/start?next=%2Fkabinet">Войдите</a>, найдите свой номер в{" "}
          <Link href="/nomera">справочнике</Link> и нажмите «Это мой бизнес».
        </p>
      )}

      {user && !ready && <p className="page-sub">{CABINET_UNAVAILABLE.text}</p>}

      {user && ready && user.role === "superadmin" && (
        <>
          <CabinetStaff claims={claims} edits={edits} />
          <CabinetComments mode="staff" rows={staffComments} hiddenDays={HIDDEN_RETENTION_DAYS} />
        </>
      )}

      {user && ready && owned.length === 0 && user.role !== "superadmin" && (
        <p className="page-sub">
          {pendingMine > 0
            ? "Заявка отправлена: мы позвоним по номеру из справочника, чтобы подтвердить, что он ваш. После этого карточка появится здесь."
            : <>У вас пока нет карточек. Найдите свой номер в <Link href="/nomera">справочнике</Link> и нажмите «Это мой бизнес».</>}
        </p>
      )}

      {user && ready && owned.length > 0 && (
        <>
          <CabinetOwner entries={owned} requests={requests} ratings={ratings} />
          <CabinetComments mode="owner" rows={ownerComments} hiddenDays={HIDDEN_RETENTION_DAYS} />
        </>
      )}
    </main>
  );
}
