import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  updated: [] as Record<string, unknown>[],
  selects: [] as unknown[][],
  attribution: null as { partnerId: string; distributorId: string; createdAt: Date } | null,
  attributeUser: vi.fn(),
  failLookup: false,
}));

vi.mock('@/lib/db/client', () => ({
  db: {
    insert: () => ({ values: (v: Record<string, unknown>) => { h.inserted.push(v); return { returning: async () => [{ id: 'o1', invoiceNo: v.invoiceNo }] }; } }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => h.selects.shift() ?? [] }) }) }),
    update: () => ({ set: (v: Record<string, unknown>) => { h.updated.push(v); return { where: async () => undefined }; } }),
  },
}));
vi.mock('@/lib/referral/service', () => ({
  attributeUser: h.attributeUser,
  getAttribution: async () => { if (h.failLookup) throw new Error('db'); return h.attribution; },
  getDistributorConfig: async () => ({ feePctByCategory: { plastic_surgery: 30, dermatology: 25, default: 20 } }),
}));
vi.mock('@/lib/notify/admin-alert', () => ({ sendAdminTelegram: async () => false }));
vi.mock('@/lib/encryption/pgcrypto', () => ({ encryptPii: async () => 'enc' }));
vi.mock('@/lib/push/expo', () => ({ fill: (s: string) => s, sendPushToUser: async () => 0 }));
vi.mock('@/lib/ai/trip-planner', () => ({ sendTripEmail: async () => false }));
vi.mock('@/lib/voucher/token', () => ({ voucherUrl: () => 'https://example.test/v' }));

const { createHospitalVisitRequest, confirmHospitalVisit } = await import('@/lib/hospital-visit/service');

const input = {
  locale: 'ja', hospitalId: 'h1', hospitalName: '듀이디의원', name: 'A', gender: 'female', countryCode: 'JP', phone: '1', messengerType: 'LINE', messengerId: 'x',
  email: null, birthDate: '1990-01-01', visitYmd: '2027-01-05', visitTime: '10:00', memo: 'm', interests: [], conversationId: null, passportNo: null, userId: 'u1', userEmail: 'a@b.c',
};
const att = (createdAt = new Date('2026-12-01')) => ({ partnerId: 'p1', distributorId: 'd1', createdAt });

beforeEach(() => {
  h.inserted.length = 0; h.updated.length = 0; h.selects.length = 0; h.attribution = null; h.failLookup = false; h.attributeUser.mockReset();
});

describe('진료 예약의 파트너 귀속', () => {
  it('소개로 온 회원이면 파트너와 병원 진료과·요율을 예약에 남긴다', async () => {
    h.attribution = att(); h.selects.push([{ primaryCategories: ['dermatology'] }]);
    await createHospitalVisitRequest({ ...input, refCode: 'KR_0001' });
    expect(h.attributeUser).toHaveBeenCalledWith('u1', 'KR_0001', 'visit');
    expect(h.inserted[0]).toMatchObject({ kind: 'hospital_visit', status: 'issued', totalWon: 0, partnerId: 'p1', distributorId: 'd1', procedureCategory: 'dermatology', hospitalFeeBp: 2500 });
  });

  it('소개가 없으면 예전과 같다', async () => {
    await createHospitalVisitRequest(input);
    expect(h.attributeUser).not.toHaveBeenCalled();
    expect(h.inserted[0]).not.toHaveProperty('distributorId');
    expect(h.inserted[0]).not.toHaveProperty('procedureCategory');
  });

  it('귀속 조회가 실패해도 예약은 만들어진다', async () => {
    h.failLookup = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(createHospitalVisitRequest(input)).resolves.toMatchObject({ orderId: 'o1' });
    expect(h.inserted[0]).not.toHaveProperty('distributorId');
    warn.mockRestore();
  });

  it('확정할 때 빠진 귀속을 채우되, 예약보다 늦게 귀속된 회원은 제외한다', async () => {
    const order = { id: 'o1', kind: 'hospital_visit', status: 'issued', invoiceNo: 'GU-1', locale: 'ja', userId: 'u1', userEmail: null, distributorId: null, createdAt: new Date('2026-12-05'), reserveYmd: '2027-01-05', reserveTime: '10:00', reserveDate: '', paidAt: null, meta: { hospitalId: 'h1' }, hospitalName: 'x' };
    h.attribution = att(); h.selects.push([order], [{ primaryCategories: ['plastic_surgery'] }]);
    await confirmHospitalVisit('o1', {});
    expect(h.updated[0]).toMatchObject({ status: 'paid', distributorId: 'd1', procedureCategory: 'plastic_surgery', hospitalFeeBp: 3000 });

    h.attribution = att(new Date('2026-12-06')); h.selects.push([order]);
    await confirmHospitalVisit('o1', {});
    expect(h.updated[1]).not.toHaveProperty('distributorId');
  });
});
