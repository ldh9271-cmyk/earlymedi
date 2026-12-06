/** 예약 가능 기간 — 서울 기준 오늘 포함 3일째(오늘 + 2일) ~ 오늘 + 3개월 (2026-12-06 규칙) */
import { describe, expect, it } from 'vitest';
import { BOOKING_LEAD_DAYS, bookingWindow, isWithinBookingWindow, seoulTodayYmd } from '@/lib/booking/window';

describe('bookingWindow', () => {
  it('하한은 오늘 포함 3일째(모레), 상한은 오늘 + 3개월 (서울 날짜)', () => {
    const now = new Date('2026-12-06T03:00:00Z'); // 12-06 12:00 KST
    expect(BOOKING_LEAD_DAYS).toBe(2);
    expect(seoulTodayYmd(now)).toBe('2026-12-06');
    expect(bookingWindow(now)).toEqual({ min: '2026-12-08', max: '2027-03-06' });
  });
  it('서울 자정 직후에는 날짜가 바뀐 기준으로 계산한다', () => {
    const now = new Date('2026-12-06T15:30:00Z'); // 12-07 00:30 KST
    expect(seoulTodayYmd(now)).toBe('2026-12-07');
    expect(bookingWindow(now).min).toBe('2026-12-09');
  });
  it('월말·연말을 넘겨도 날짜가 맞다', () => {
    expect(bookingWindow(new Date('2026-12-30T03:00:00Z')).min).toBe('2027-01-01');
    expect(bookingWindow(new Date('2027-02-27T03:00:00Z')).min).toBe('2027-03-01');
  });
  it('당일·내일·3개월 밖·형식 오류는 거절, 모레부터 받는다', () => {
    const now = new Date('2026-12-06T03:00:00Z');
    for (const ymd of ['2026-12-06', '2026-12-07', '2027-03-07', '2026-12-5', '']) {
      expect(isWithinBookingWindow(ymd, now)).toBe(false);
    }
    for (const ymd of ['2026-12-08', '2027-01-15', '2027-03-06']) {
      expect(isWithinBookingWindow(ymd, now)).toBe(true);
    }
  });
});
