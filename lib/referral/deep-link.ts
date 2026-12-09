/**
 * 추천 링크의 목적지(?to=) — /r/<코드>?l=ja&to=clinics/dewyd-clinic-sinsa
 *
 * 제휴 사이트가 특정 병원·상품 페이지로 바로 보내는 전용 링크를 만들 수 있게 한다.
 * 바깥 주소로 튀는 데 쓰이지 않도록 우리 사이트의 공개 목록·상세 경로만 받고, 나머지는 null(홈으로).
 *
 *   clinics/<slug>      병원 상세      clinics      병원 목록
 *   listings/<slug>     상품 상세
 *
 * 앞의 '/' 와 언어 접두사(/ja/…)는 있어도 되고, 언어는 ?l= 이 정한다.
 */
import { isPublicLocale, type PublicLocale } from '@/lib/i18n/locales';

/** 한글 slug(드림성형외과)도 있어 문자·숫자·하이픈·밑줄만 허용한다. */
const SLUG = /^[\p{L}\p{N}_-]{1,160}$/u;
const SECTIONS = new Set(['clinics', 'listings']);

export function referralTargetPath(raw: string | null | undefined, locale: PublicLocale): string | null {
  if (!raw) return null;
  const parts = raw.trim().replace(/^\//, '').replace(/\/$/, '').split('/');
  if (parts[0] && isPublicLocale(parts[0])) parts.shift();
  const [section, slug, ...rest] = parts;
  if (!section || rest.length > 0 || !SECTIONS.has(section)) return null;
  if (slug === undefined) return section === 'clinics' ? `/${locale}/clinics` : null;
  if (!SLUG.test(slug)) return null;
  return `/${locale}/${section}/${encodeURIComponent(slug)}`;
}
