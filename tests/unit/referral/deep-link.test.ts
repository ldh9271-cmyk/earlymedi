import { describe, expect, it } from 'vitest';
import { referralTargetPath } from '@/lib/referral/deep-link';

describe('추천 링크 목적지(?to=)', () => {
  it('병원·상품 상세와 병원 목록으로 보낸다', () => {
    expect(referralTargetPath('clinics/dewyd-clinic-sinsa', 'ja')).toBe('/ja/clinics/dewyd-clinic-sinsa');
    expect(referralTargetPath('/clinics/dewyd-clinic-sinsa/', 'en')).toBe('/en/clinics/dewyd-clinic-sinsa');
    expect(referralTargetPath('listings/kpop-dream-3n4d', 'zh')).toBe('/zh/listings/kpop-dream-3n4d');
    expect(referralTargetPath('clinics', 'en')).toBe('/en/clinics');
  });

  it('한글 slug 는 인코딩하고, 주소에 붙은 언어보다 ?l= 을 따른다', () => {
    expect(referralTargetPath('clinics/드림성형외과', 'en')).toBe(`/en/clinics/${encodeURIComponent('드림성형외과')}`);
    expect(referralTargetPath('/kr/clinics/dewyd-clinic-sinsa', 'ja')).toBe('/ja/clinics/dewyd-clinic-sinsa');
  });

  it('바깥 주소·다른 화면으로는 보내지 않는다', () => {
    for (const bad of [
      null, '', '/', '//evil.com', 'https://evil.com/clinics/a', '/\\evil.com', 'clinics/../master', 'clinics/..', 'clinics/a/b',
      'clinics/a?x=1', 'clinics/a#x', 'clinics/a%2f..', 'clinics//evil.com', 'master/orders', 'me', 'listings', 'api/ref/attribute', 'ja',
    ]) expect(referralTargetPath(bad, 'en'), String(bad)).toBeNull();
  });
});
