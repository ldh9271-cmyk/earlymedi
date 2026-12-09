import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ clicks: 0 }));
vi.mock('@/lib/db/client', () => ({ db: { update: () => ({ set: () => ({ where: async () => { h.clicks += 1; } }) }) } }));
vi.mock('@/lib/referral/service', () => ({
  REF_COOKIE: 'gu_ref', REF_JOIN_COOKIE: 'gu_ref_join', REF_COOKIE_MAX_AGE: 31_536_000,
  getPartnerByCode: async (c: string) => (c === 'KR_0001' ? { id: 'p', code: 'KR_0001', role: 'distributor', landingLocale: 'en' } : null),
}));
const { GET } = await import('@/app/r/[code]/route');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
const open = async (qs: string, ua = 'Mozilla/5.0 (Macintosh)', code = 'kr_0001') => {
  const res = await GET(new Request(`https://www.glowuptour.com/r/${code}${qs}`, { headers: { 'user-agent': ua } }), { params: { code } });
  return { to: new URL(res.headers.get('location') ?? '').pathname, host: new URL(res.headers.get('location') ?? '').host, cookie: res.headers.get('set-cookie') ?? '' };
};
beforeEach(() => { h.clicks = 0; });

describe('/r/<코드> 추천 링크', () => {
  it('?to= 가 있으면 컴퓨터와 휴대폰 모두 그 병원 페이지로 보내고 추천 쿠키를 심는다', async () => {
    for (const ua of ['Mozilla/5.0 (Macintosh)', IPHONE]) {
      const r = await open('?l=ja&to=clinics/dewyd-clinic-sinsa', ua);
      expect(r.to).toBe('/ja/clinics/dewyd-clinic-sinsa');
      expect(r.cookie).toContain('gu_ref=KR_0001');
    }
    expect(h.clicks).toBe(2);
  });

  it('?to= 가 없으면 예전과 같다 — 컴퓨터는 홈, 휴대폰은 앱 안내, 초대는 추천 화면', async () => {
    expect((await open('')).to).toBe('/en');
    expect((await open('', IPHONE)).to).toBe('/en/r/KR_0001');
    expect((await open('?join=1&to=clinics/a')).to).toBe('/en/me/referral');
  });

  it('허용하지 않는 목적지와 모르는 코드는 우리 사이트 안에 머문다', async () => {
    const bad = await open('?to=//evil.com');
    expect([bad.host, bad.to]).toEqual(['www.glowuptour.com', '/en']);
    expect((await open('?l=en&to=clinics/a', undefined, 'NOPE')).to).toBe('/en');
  });
});
