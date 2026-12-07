import Link from 'next/link';
import ConsultButtons from '@/app/[locale]/_components/consult-buttons';
import { notFound } from 'next/navigation';
import { and, eq, inArray } from 'drizzle-orm';
import type { Metadata } from 'next';
import type { PublicLocale } from '@/lib/i18n/locales';
import { getDictionary } from '@/lib/i18n/get-dictionary';
import { localesForMedia } from '@/lib/i18n/locale-cover';
import type { Dictionary } from '@/lib/i18n/dictionaries/kr';
import { localizeKoLabel } from '@/lib/i18n/ko-label';
import { db } from '@/lib/db/client';
import { hospitals } from '@/drizzle/schema/hospitals';
import { hospitalLocaleContent } from '@/drizzle/schema/hospital-locale-content';
import OpenStatusBadge from '@/components/shared/open-status-badge';
import { loadHolidayYmds } from '@/lib/hours/holidays';
import { parseKoHours } from '@/lib/hours/parse-ko';
import { OG_IMAGE_META } from '@/lib/seo/og-image';
import { normalizeWeeklyHours, seoulParts, type HoursException, type WeeklyHours } from '@/lib/hours/status';
import { upcomingExceptions } from '@/lib/hours/exceptions';
import { LOCALE_TO_BCP47 } from '@/lib/i18n/locales';
import { HOSPITAL_CAT_TO_DEPT } from '@/lib/certified';

export const dynamic = 'force-dynamic';

// 카테고리 라벨은 dict.clinicsPage.categories 에서 로케일별로 조회.

// 모바일 반응형 오버라이드 — 패키지 상세와 동일한 1컬럼 정리.
// (plain string concat — SWC 인라인 CSS 파서 함정 회피)
const CLINIC_DETAIL_CSS =
  '@media (max-width: 768px) {'
  + '.m-cd-page { padding: 20px 16px 120px !important; }'
  + '.m-cd-title { font-size: 22px !important; margin-top: 10px !important; }'
  + '.m-cd-mosaic { display: block !important; aspect-ratio: 16/10 !important; }'
  + '.m-cd-mosaic .m-cd-tile { display: none !important; }'
  + '.m-cd-strip { grid-template-columns: repeat(2, 1fr) !important; aspect-ratio: 16/9 !important; }'
  + '.m-cd-body { grid-template-columns: 1fr !important; gap: 28px !important; margin-top: 24px !important; }'
  + '.m-cd-card { position: static !important; }'
  + '}'
  // 데스크톱(≥1024)에서는 우측 문의 카드가 CTA 를 담당 — 하단 고정
  // 바 숨김 (패키지 상세 .m-ld-bottom-bar 와 동일한 정책).
  + '@media (min-width: 1024px) {'
  + '.m-cd-bottom-bar { display: none !important; }'
  + '}';

/**
 * Per-locale SEO metadata — unchanged from the previous version.
 * Pulls seo_title / seo_description from hospital_locale_content for
 * the current locale with falls back through locale name → base name
 * and locale intro → base notes.
 */
export async function generateMetadata({
  params,
}: {
  params: { locale: PublicLocale; slug: string };
}): Promise<Metadata> {
  let resolvedSlug = params.slug;
  try {
    resolvedSlug = decodeURIComponent(params.slug);
  } catch {
    /* malformed escapes — keep raw */
  }
  const candidates = Array.from(new Set([params.slug, resolvedSlug]));

  let baseName: string | null = null;
  let baseNotes: string | null = null;
  let hospitalId: string | null = null;
  try {
    const [b] = await db
      .select({ id: hospitals.id, name: hospitals.name, notes: hospitals.notes })
      .from(hospitals)
      .where(inArray(hospitals.slug, candidates))
      .limit(1);
    if (b) {
      baseName = b.name;
      baseNotes = b.notes;
      hospitalId = b.id;
    }
  } catch {
    /* swallow — return empty metadata if base lookup fails */
  }
  if (!baseName || !hospitalId) return {};

  let lcRow: { name: string | null; intro: string | null; seoTitle: string | null; seoDescription: string | null } | null = null;
  try {
    const [r] = await db
      .select({
        name: hospitalLocaleContent.name,
        intro: hospitalLocaleContent.intro,
        seoTitle: hospitalLocaleContent.seoTitle,
        seoDescription: hospitalLocaleContent.seoDescription,
      })
      .from(hospitalLocaleContent)
      .where(
        and(
          eq(hospitalLocaleContent.hospitalId, hospitalId),
          eq(hospitalLocaleContent.locale, params.locale),
        ),
      )
      .limit(1);
    lcRow = r ?? null;
  } catch {
    /* table missing — fall through */
  }

  const displayName = lcRow?.name?.trim() || baseName;
  const title = lcRow?.seoTitle?.trim() || `${displayName} | 글로우업투어`;
  const descRaw = lcRow?.seoDescription?.trim() || lcRow?.intro?.trim() || baseNotes?.trim() || '';
  const description = descRaw.length > 160 ? `${descRaw.slice(0, 157)}…` : descRaw || undefined;

  const url = `/${params.locale}/clinics/${params.slug}`;
  return {
    title,
    description,
    alternates: {
      canonical: url,
      languages: {
        ko: `/kr/clinics/${params.slug}`,
        en: `/en/clinics/${params.slug}`,
        'zh-CN': `/zh/clinics/${params.slug}`,
        ja: `/ja/clinics/${params.slug}`,
        ru: `/ru/clinics/${params.slug}`,
        vi: `/vi/clinics/${params.slug}`,
      },
    },
    openGraph: {
      title,
      description,
      url,
      type: 'website',
      locale: ({
        kr: 'ko_KR',
        zh: 'zh_CN',
        ja: 'ja_JP',
        ru: 'ru_RU',
        vi: 'vi_VN',
        en: 'en_US',
      } as const)[params.locale] ?? 'en_US',
      // 링크 미리보기는 항상 글로우업투어 브랜드 이미지 — 없으면 카카오톡이 본문 첫 이미지(에스크로 마크)를 집는다
      images: [OG_IMAGE_META],
    },
    twitter: { card: 'summary_large_image', title, description, images: [OG_IMAGE_META.url] },
  };
}

/**
 * Hospital detail page — Airbnb design language.
 *
 * Data layer is unchanged from the previous version (locale-first
 * overrides with COALESCE-style fallback). What changed is the shell:
 * 1280px max-width, Airbnb-style gallery mosaic (1 big + 4 small when
 * we have 5+ images), title row with KOIHA badge inline, 2-column
 * layout with a sticky #ff385c inquiry card on the right.
 */
export default async function ClinicDetailPage({
  params,
}: {
  params: { locale: PublicLocale; slug: string };
}): Promise<JSX.Element> {
  const dict = await getDictionary(params.locale);

  let resolvedSlug = params.slug;
  try {
    resolvedSlug = decodeURIComponent(params.slug);
  } catch {
    /* malformed % escapes — fall back to raw */
  }
  const candidates = Array.from(new Set([params.slug, resolvedSlug]));

  type RowShape = {
    id: string;
    name: string;
    slug: string;
    countryCode: string;
    addressJson: { city?: string } | null;
    primaryCategories: unknown;
    foreignPatientLicenseNumber: string | null;
    coverImageUrl: string | null;
    galleryImageUrls?: unknown;
    landingImageUrl?: string | null;
    notes: string | null;
    details?: unknown;
    isActiveForMatching?: boolean;
  };
  let row: RowShape | undefined;
  try {
    const [r] = await db
      .select({
        id: hospitals.id,
        name: hospitals.name,
        slug: hospitals.slug,
        countryCode: hospitals.countryCode,
        addressJson: hospitals.addressJson,
        primaryCategories: hospitals.primaryCategories,
        foreignPatientLicenseNumber: hospitals.foreignPatientLicenseNumber,
        coverImageUrl: hospitals.coverImageUrl,
        galleryImageUrls: hospitals.galleryImageUrls,
        landingImageUrl: hospitals.landingImageUrl,
        notes: hospitals.notes,
        details: hospitals.details,
        isActiveForMatching: hospitals.isActiveForMatching,
      })
      .from(hospitals)
      .where(inArray(hospitals.slug, candidates))
      .limit(1);
    row = r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('does not exist') || msg.includes('column')) {
      const [r] = await db
        .select({
          id: hospitals.id,
          name: hospitals.name,
          slug: hospitals.slug,
          countryCode: hospitals.countryCode,
          addressJson: hospitals.addressJson,
          primaryCategories: hospitals.primaryCategories,
          foreignPatientLicenseNumber: hospitals.foreignPatientLicenseNumber,
          coverImageUrl: hospitals.coverImageUrl,
          notes: hospitals.notes,
          isActiveForMatching: hospitals.isActiveForMatching,
        })
        .from(hospitals)
        .where(inArray(hospitals.slug, candidates))
        .limit(1);
      row = r;
    } else {
      throw e;
    }
  }

  // 비활성(폐업 등) 병원 상세는 404 — 목록·사이트맵·AI 상담과 같은 기준 (2026-10-21 세라성형외과 폐업)
  if (!row || row.isActiveForMatching === false) notFound();

  let lc: {
    name: string | null;
    intro: string | null;
    coverImageUrl: string | null;
    galleryImageUrls: string[];
    landingImageUrl: string | null;
  } | null = null;
  try {
    const rows = await db
      .select({
        name: hospitalLocaleContent.name,
        intro: hospitalLocaleContent.intro,
        locale: hospitalLocaleContent.locale,
        coverImageUrl: hospitalLocaleContent.coverImageUrl,
        galleryImageUrls: hospitalLocaleContent.galleryImageUrls,
        landingImageUrl: hospitalLocaleContent.landingImageUrl,
      })
      .from(hospitalLocaleContent)
      .where(
        and(
          eq(hospitalLocaleContent.hospitalId, row.id),
          inArray(hospitalLocaleContent.locale, localesForMedia(params.locale)),
        ),
      );
    // 텍스트는 해당 로케일 행에서, 사진은 없으면 kr 행에서 (언어 공통 자산)
    const mine = rows.find((x) => x.locale === params.locale) ?? null;
    const krRow = rows.find((x) => x.locale === 'kr') ?? null;
    const krGallery = (krRow?.galleryImageUrls ?? []) as string[];
    const myGallery = (mine?.galleryImageUrls ?? []) as string[];
    if (mine || krRow) {
      lc = {
        name: mine?.name ?? null,
        intro: mine?.intro ?? null,
        coverImageUrl: mine?.coverImageUrl || krRow?.coverImageUrl || null,
        galleryImageUrls: myGallery.length > 0 ? myGallery : krGallery,
        landingImageUrl: mine?.landingImageUrl || krRow?.landingImageUrl || null,
      };
    }
  } catch {
    /* table missing — fall through to base */
  }

  const address = row.addressJson ?? {};
  const cats = (row.primaryCategories ?? []) as string[];
  const isKoiha = !!row.foreignPatientLicenseNumber;

  const displayName = lc?.name?.trim() || row.name;
  const aboutText = lc?.intro?.trim() || row.notes?.trim() || null;
  const detailData = (row.details ?? {}) as ClinicDetails;
  // 진료 중/종료 배지 — 관리자 입력(hoursWeekly) 우선, 없으면 자유 문장 진료시간을 파싱. 공휴일은 kr_holidays.
  const baseWeekly: WeeklyHours | null = normalizeWeeklyHours(detailData.hoursWeekly) ?? parseKoHours(detailData.hours);
  // 날짜별 예외(임시 휴무·특별진료, 마스터 입력 details.hoursExceptions)는 요일 규칙 위에 얹는다
  const hoursExceptions: HoursException[] = Array.isArray(detailData.hoursExceptions) ? detailData.hoursExceptions : [];
  const weeklyHours: WeeklyHours | null = baseWeekly ? (hoursExceptions.length ? { ...baseWeekly, exceptions: hoursExceptions } : baseWeekly) : null;
  const upcomingClosures = upcomingExceptions(hoursExceptions, seoulParts(new Date()).ymd, 8);
  const holidays = weeklyHours ? await loadHolidayYmds().catch(() => [] as string[]) : [];
  const coverUrl = lc?.coverImageUrl || row.coverImageUrl;
  const galleryRaw = lc?.galleryImageUrls && lc.galleryImageUrls.length > 0
    ? lc.galleryImageUrls
    : ((row.galleryImageUrls ?? []) as string[]);
  const gallery = galleryRaw ?? [];
  const landingUrl = lc?.landingImageUrl || row.landingImageUrl || null;

  return (
    <article className="m-cd-page" style={{ maxWidth: 1280, margin: '0 auto', padding: '32px 40px 80px' }}>
      <style dangerouslySetInnerHTML={{ __html: CLINIC_DETAIL_CSS }} />
      <Link
        href={`/${params.locale}/clinics`}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          color: '#222', fontSize: 14, fontWeight: 500,
          textDecoration: 'none',
        }}
      >
        ← {dict.clinicsPage.backToAll}
      </Link>

      <h1
        className="m-cd-title"
        style={{
          margin: '14px 0 4px',
          fontSize: 26, fontWeight: 700, letterSpacing: '-0.5px',
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12,
        }}
      >
        {displayName}
        {weeklyHours ? <OpenStatusBadge hours={weeklyHours} holidays={holidays} labels={dict.openStatus} /> : null}
        {isKoiha ? (
          <span
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4,
              fontSize: 11, fontWeight: 600,
              background: '#ecfdf5', color: '#047857',
              border: '1px solid #a7f3d0',
              borderRadius: 9999, padding: '3px 9px',
              letterSpacing: '0.3px',
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M9 12l2 2 4-4" />
              <circle cx="12" cy="12" r="9" />
            </svg>
            KOIHA
          </span>
        ) : null}
      </h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, color: '#6a6a6a' }}>
        {address.city ? <span>{localizeKoLabel(address.city, params.locale)} · {row.countryCode}</span> : null}
        {cats.length > 0 ? (
          <span>
            · {cats.slice(0, 3).map((c) => categoryOrDeptLabel(c, dict.clinicsPage)).join(' · ')}
          </span>
        ) : null}
      </div>

      {/* Hero gallery — Airbnb-style mosaic.
          5+ images → 1 big + 4 small (60/40 split, 4 tiles in 2x2).
          1 image → single cover.
          0 image + 0 cover → soft gradient fallback. */}
      <div style={{ marginTop: 20 }}>
        {coverUrl && gallery.length >= 4 ? (
          <div
            className="m-cd-mosaic"
            style={{
              display: 'grid',
              gridTemplateColumns: '2fr 1fr 1fr',
              gridTemplateRows: '1fr 1fr',
              gap: 8,
              aspectRatio: '2/1',
              borderRadius: 20, overflow: 'hidden',
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={coverUrl}
              alt={displayName}
              style={{
                gridRow: '1 / span 2',
                width: '100%', height: '100%', objectFit: 'cover',
              }}
              loading="eager"
            />
            {gallery.slice(0, 4).map((url, idx) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={url}
                className="m-cd-tile"
                src={url}
                alt={`${displayName} ${idx + 1}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                loading={idx === 0 ? 'eager' : 'lazy'}
              />
            ))}
          </div>
        ) : coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={coverUrl}
            alt={displayName}
            style={{
              width: '100%', aspectRatio: '16/9', objectFit: 'cover',
              borderRadius: 20, display: 'block',
            }}
            loading="eager"
          />
        ) : gallery.length > 0 ? (
          <div
            className="m-cd-strip"
            style={{
              display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8,
              aspectRatio: '16/6',
              borderRadius: 20, overflow: 'hidden',
            }}
          >
            {gallery.slice(0, 4).map((url, idx) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={url}
                src={url}
                alt={`${displayName} ${idx + 1}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                loading={idx === 0 ? 'eager' : 'lazy'}
              />
            ))}
          </div>
        ) : (
          <div
            style={{
              aspectRatio: '16/6', borderRadius: 20,
              background: 'linear-gradient(135deg, #f7f7f7 0%, #ebebeb 100%)',
            }}
          />
        )}
      </div>

      {/* Body — 2-column layout with sticky inquiry card (mobile 1-col) */}
      <div
        className="m-cd-body"
        style={{
          display: 'grid', gridTemplateColumns: '1.6fr 1fr', gap: 48,
          marginTop: 32, alignItems: 'start',
        }}
      >
        <div>
          <h2 style={{ fontSize: 21, fontWeight: 700, margin: '0 0 12px' }}>
            {dict.featured.title}
          </h2>
          <div style={{ fontSize: 15, lineHeight: 1.7, color: '#3f3f3f' }}>
            {aboutText ? (
              <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{aboutText}</p>
            ) : !landingUrl ? (
              <p style={{ color: '#6a6a6a', margin: 0 }}>{dict.clinicsPage.introComingSoon}</p>
            ) : null}
          </div>

          {/* 구조화 콘텐츠 — hospitals.details (병원 홈페이지 기반). */}
          <ClinicDetailSections d={detailData} t={dict.clinicsPage} locale={params.locale} hoursBadge={weeklyHours ? <OpenStatusBadge hours={weeklyHours} holidays={holidays} labels={dict.openStatus} size="sm" /> : null}
            schedule={upcomingClosures.length ? <HoursExceptionList list={upcomingClosures} bcp47={LOCALE_TO_BCP47[params.locale]} labels={dict.openStatus} /> : null} />

          {landingUrl ? (
            <div
              style={{
                marginTop: 24,
                overflow: 'hidden', borderRadius: 16,
                border: '1px solid #ebebeb',
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={landingUrl}
                alt={displayName}
                style={{ width: '100%', display: 'block' }}
                loading="lazy"
              />
            </div>
          ) : null}

          <div style={{ height: 1, background: '#ebebeb', margin: '32px 0' }} />

          <h2 style={{ fontSize: 21, fontWeight: 700, margin: '0 0 12px' }}>
            {dict.nav.reviews}
          </h2>
          <p style={{ fontSize: 14, color: '#6a6a6a', margin: 0 }}>
            {dict.clinicsPage.reviewsComingSoon}
          </p>
        </div>

        {/* Sticky inquiry card — same shape as Course 예약 card on /kr.
            Mobile: static full-width below the content. */}
        <div
          className="m-cd-card"
          style={{
            position: 'sticky', top: 200,
            border: '1px solid #dddddd', borderRadius: 14, padding: 24,
            boxShadow:
              'rgba(0,0,0,0.02) 0 0 0 1px, rgba(0,0,0,0.04) 0 2px 6px 0, rgba(0,0,0,0.1) 0 4px 8px 0',
          }}
        >
          <div style={{ fontSize: 16, fontWeight: 600 }}>{dict.inquiryCta.title}</div>
          <p style={{ fontSize: 13, color: '#6a6a6a', margin: '6px 0 18px', lineHeight: 1.5 }}>
            {dict.inquiryCta.subtitle}
          </p>
          <Link
            href={`/${params.locale}/inquiry?hospital=${row.id}`}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              width: '100%', height: 50,
              background: '#ff385c', color: '#fff',
              borderRadius: 8,
              fontWeight: 500, fontSize: 16,
              textDecoration: 'none',
            }}
          >
            {dict.inquiryCta.submit}
          </Link>
          {/* AI 상담 · 상담원 (2026-10-14, 모든 카테고리 상세 공통 — consult-buttons.tsx) */}
          <ConsultButtons
            locale={params.locale}
            aiLabel={dict.nav.aiConsult}
            humanLabel={dict.chat.tabHuman}
            aiPrompt={dict.chat.aiAbout.replace('{name}', displayName)}
            target={`topic:clinic:${row.slug}`}
          />
          <div
            style={{
              textAlign: 'center', fontSize: 13, color: '#6a6a6a',
              marginTop: 14,
            }}
          >
            {dict.detail.noChargeYet}
          </div>
        </div>
      </div>

      {/* Mobile/tablet 고정 하단 바 — 패키지 상세의 예약하기 바와 동일한
          문법, CTA 는 문의하기. 데스크톱에서는 우측 카드가 담당. */}
      <div
        className="m-cd-bottom-bar"
        style={{
          position: 'fixed',
          left: 0, right: 0, bottom: 0,
          background: '#fff',
          borderTop: '1px solid #ebebeb',
          padding: '12px 16px calc(12px + env(safe-area-inset-bottom))',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 12, zIndex: 40,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: 15, fontWeight: 700,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}
          >
            {displayName}
          </div>
          <div style={{ fontSize: 12, color: '#6a6a6a', marginTop: 2 }}>
            {dict.inquiryCta.subtitle}
          </div>
        </div>
        <Link
          href={`/${params.locale}/inquiry?hospital=${row.id}`}
          style={{
            background: '#ff385c', color: '#fff',
            fontSize: 15, fontWeight: 700,
            padding: '12px 22px', borderRadius: 12,
            textDecoration: 'none', whiteSpace: 'nowrap', flexShrink: 0,
          }}
        >
          {dict.clinicsPage.inquireCta}
        </Link>
      </div>
    </article>
  );
}

// ─── 구조화 상세 섹션 (2026-07-26) ─────────────────────────────────
// hospitals.details 에 담긴 병원 홈페이지 기반 정보를 카드형으로 렌더.
// 값이 없는 블록은 통째로 생략해 빈 제목이 남지 않게 한다.
/**
 * 병원 주 카테고리 → 화면 라벨. 카드 카테고리 사전(categories)에 없는 키(orthopedic · cardiology 등)는
 * 전국 병원 찾기의 진료과 사전(depts)으로 대신한다 — 원래는 'orthopedic' 같은 내부 키가 그대로 보였다.
 */
function categoryOrDeptLabel(c: string, t: Dictionary['clinicsPage']): string {
  const cat = (t.categories as Record<string, string>)[c];
  if (cat) return cat;
  const dept = HOSPITAL_CAT_TO_DEPT[c]?.[0];
  return (dept && (t.depts as Record<string, string>)[dept]) || c;
}

type ClinicDetails = {
  tagline?: string;
  phone?: string;
  clinicPhone?: string;
  hours?: string;
  /** 관리자 입력 요일별 진료시간 — 진료 중/종료 배지 계산용 (없으면 hours 문장을 파싱) */
  hoursWeekly?: WeeklyHours;
  /** 날짜별 예외 — 임시 휴무 · 공휴일 특별진료 (마스터 입력) */
  hoursExceptions?: HoursException[];
  website?: string;
  station?: string;
  signatureProcedures?: string[];
  departments?: Array<{ title: string; items: string[] }>;
  doctors?: Array<{ name: string; role: string }>;
  facilities?: string[];
  foreignSupport?: { languages?: string[]; note?: string };
  trust?: string[];
  /** 의료광고 준수용 안내 문구 — 효과 개인차·상담 후 결정 등. */
  notice?: string;
};

function ClinicDetailSections({
  d,
  t,
  locale,
  hoursBadge,
  schedule,
}: {
  d: ClinicDetails;
  t: Dictionary['clinicsPage'];
  locale: PublicLocale;
  hoursBadge?: React.ReactNode;
  /** 휴무·특별진료 안내 목록 (날짜별 예외) — 진료시간 줄 아래 */
  schedule?: React.ReactNode;
}): JSX.Element | null {
  // details 안의 한국어 라벨은 생성된 번역 맵으로 치환 (kr 은 원문 유지).
  const L = (v: string): string => localizeKoLabel(v, locale);
  const hasAny =
    (d.signatureProcedures?.length ?? 0) > 0 ||
    (d.departments?.length ?? 0) > 0 ||
    (d.doctors?.length ?? 0) > 0 ||
    (d.facilities?.length ?? 0) > 0 ||
    !!d.foreignSupport ||
    !!d.phone || !!d.hours || !!d.station || !!d.website;
  if (!hasAny) return null;

  const h2: React.CSSProperties = { fontSize: 18, fontWeight: 700, margin: '28px 0 12px' };
  const chip: React.CSSProperties = {
    display: 'inline-block',
    border: '1px solid #ffd7de', background: '#fff5f7', color: '#c81e42',
    borderRadius: 9999, padding: '7px 14px', fontSize: 13, fontWeight: 600,
  };

  return (
    <div>
      {d.tagline ? (
        <p style={{ fontSize: 15, color: '#ff385c', fontWeight: 600, margin: '18px 0 0', lineHeight: 1.5 }}>
          {L(d.tagline)}
        </p>
      ) : null}

      {d.signatureProcedures?.length ? (
        <>
          <h3 style={h2}>{t.detailProcedures}</h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {d.signatureProcedures.map((p) => (
              <span key={p} style={chip}>{L(p)}</span>
            ))}
          </div>
        </>
      ) : null}

      {d.departments?.length ? (
        <>
          <h3 style={h2}>{t.detailDepartments}</h3>
          <div
            style={{
              display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12,
            }}
          >
            {d.departments.map((dep) => (
              <div
                key={dep.title}
                style={{ border: '1px solid #ebebeb', borderRadius: 12, padding: '14px 16px' }}
              >
                <div style={{ fontSize: 14, fontWeight: 700 }}>{L(dep.title)}</div>
                {/* 항목을 ' · ' 로 이어 붙이면 항목이 많을 때 한 문단으로 뭉개진다 — 칩으로 줄바꿈 */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                  {dep.items.map((item) => (
                    <span
                      key={item}
                      style={{
                        display: 'inline-block', fontSize: 12.5, lineHeight: 1.4, color: '#3f3f3f',
                        background: '#f7f7f7', border: '1px solid #ececec', borderRadius: 999, padding: '3px 10px',
                      }}
                    >
                      {L(item)}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {d.doctors?.length ? (
        <>
          <h3 style={h2}>{t.detailDoctors}</h3>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {d.doctors.map((doc) => (
              <li key={doc.name} style={{ display: 'flex', gap: 10, alignItems: 'baseline', fontSize: 14 }}>
                <span style={{ fontWeight: 700, flexShrink: 0 }}>{L(doc.name)}</span>
                <span style={{ color: '#6a6a6a' }}>{L(doc.role)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {d.facilities?.length ? (
        <>
          <h3 style={h2}>{t.detailFacilities}</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14, lineHeight: 1.7, color: '#3f3f3f' }}>
            {d.facilities.map((x) => <li key={x}>{L(x)}</li>)}
          </ul>
        </>
      ) : null}

      {d.foreignSupport ? (
        <>
          <h3 style={h2}>{t.detailForeign}</h3>
          {d.foreignSupport.languages?.length ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              {d.foreignSupport.languages.map((l) => (
                <span
                  key={l}
                  style={{
                    display: 'inline-block', border: '1px solid #dddddd',
                    borderRadius: 9999, padding: '6px 13px', fontSize: 13, color: '#222',
                  }}
                >
                  {L(l)}
                </span>
              ))}
            </div>
          ) : null}
          {d.foreignSupport.note ? (
            <p style={{ fontSize: 14, color: '#3f3f3f', margin: 0, lineHeight: 1.6 }}>
              {L(d.foreignSupport.note)}
            </p>
          ) : null}
        </>
      ) : null}

      {d.phone || d.hours || d.station || d.website ? (
        <>
          <h3 style={h2}>{t.detailInfo}</h3>
          <div
            style={{
              border: '1px solid #ebebeb', borderRadius: 14, padding: '16px 18px',
              display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14,
            }}
          >
            {d.phone ? (
              <InfoRow label={t.detailPhone}>
                <a href={`tel:${d.phone.replace(/[^0-9+]/g, '')}`} style={{ color: '#222', textDecoration: 'none' }}>
                  {d.phone}{d.clinicPhone ? ` / ${d.clinicPhone}` : ''}
                </a>
              </InfoRow>
            ) : null}
            {d.hours ? <InfoRow label={t.detailHours}>{hoursBadge ? <span style={{ display: 'inline-block', marginRight: 8, verticalAlign: 'middle' }}>{hoursBadge}</span> : null}{L(d.hours)}</InfoRow> : null}
            {schedule}
            {d.station ? <InfoRow label={t.detailStation}>{L(d.station)}</InfoRow> : null}
            {d.website ? (
              <InfoRow label={t.detailWebsite}>
                <a
                  href={d.website}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: '#ff385c', fontWeight: 600, textDecoration: 'none' }}
                >
                  {d.website.replace(/^https?:\/\//, '')}
                </a>
              </InfoRow>
            ) : null}
          </div>
        </>
      ) : null}

      {d.notice ? (
        <p
          style={{
            marginTop: 16, padding: '12px 14px',
            background: '#fafafa', border: '1px solid #ebebeb', borderRadius: 10,
            fontSize: 12, color: '#6a6a6a', lineHeight: 1.6,
          }}
        >
          {L(d.notice)}
        </p>
      ) : null}
    </div>
  );
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div style={{ display: 'flex', gap: 12 }}>
      <span style={{ width: 92, flexShrink: 0, color: '#6a6a6a' }}>{label}</span>
      <span style={{ color: '#222', lineHeight: 1.5 }}>{children}</span>
    </div>
  );
}

// ─── 휴무 · 특별진료 안내 (날짜별 예외, 2026-11-19) ─────────────────
// 병원이 공지한 임시 휴무·공휴일 특별진료를 오늘 이후 것만 날짜순으로 보여 준다. 메모는 병원 공지 문구 그대로.
function HoursExceptionList({ list, bcp47, labels }: { list: HoursException[]; bcp47: string; labels: { scheduleTitle?: string; closedDay?: string; special?: string } }): JSX.Element {
  const fmt = new Intl.DateTimeFormat(bcp47, { month: 'short', day: 'numeric', weekday: 'short', timeZone: 'Asia/Seoul' });
  const hm = (v: string): string => `${v.slice(0, 2)}:${v.slice(2)}`;
  return (
    <InfoRow label={labels.scheduleTitle ?? ''}>
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 8px' }}>
        {list.map((e) => {
          const closed = e.kind === 'closed';
          return (
            <span key={e.date} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, borderRadius: 999, padding: '3px 10px', fontSize: 12, fontWeight: 600, background: closed ? '#f5f5f5' : '#ecfdf5', color: closed ? '#6a6a6a' : '#047857' }}>
              {fmt.format(new Date(`${e.date}T00:00:00+09:00`))}
              <span style={{ fontWeight: 500, opacity: 0.9 }}>· {closed ? labels.closedDay : labels.special}{e.hours ? ` ${hm(e.hours[0])}~${hm(e.hours[1])}` : ''}{e.note ? ` (${e.note})` : ''}</span>
            </span>
          );
        })}
      </span>
    </InfoRow>
  );
}
