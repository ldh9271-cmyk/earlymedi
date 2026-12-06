/**
 * AI 상담 '대화로 예약 요청' — 프롬프트 지시문, 모델이 낸 초안의 검증·병원 확정, 진료시간 경고.
 * 실제 예약 요청 생성은 /api/ai/chat/booking (회원 확인 후 기존 문의 폼 액션 재사용).
 */
import { z } from 'zod';
import { bookingWindow, isWithinBookingWindow, seoulTodayYmd } from '@/lib/booking/window';
import { checkVisitSlot, type SlotIssue } from '@/lib/booking/visit-slot';
import type { WeeklyHours } from '@/lib/hours/status';

/** 예약 의도 — 최근 사용자 발화에 있으면 BOOKING 지시문·회원 프로필을 프롬프트에 넣는다 */
export const BOOKING_INTENT = /예약|reserv|\bbook|appoint|予約|预约|預約|запис|бронир|đặt lịch|đặt hẹn|đặt chỗ/i;

export const MESSENGERS = ['WhatsApp', 'KakaoTalk', 'LINE', 'WeChat', 'Telegram', 'Zalo', 'Viber', 'Instagram'] as const;

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hm = z.preprocess((v) => {
  const m = typeof v === 'string' ? /^(\d{1,2})[:시](\d{2})?\s*$/.exec(v.trim()) : null;
  return m ? `${String(Number(m[1])).padStart(2, '0')}:${m[2] ?? '00'}` : v;
}, z.string().regex(/^\d{2}:\d{2}$/));
const optText = (max: number) => z.string().max(max).nullish().transform((v) => (v ?? '').trim());

/** 모델이 <booking> 블록에 넣는 값 */
export const BookingDraftSchema = z.object({
  hospital: z.string().min(1).max(200),
  visitYmd: ymd,
  visitTime: hm,
  name: z.string().min(1).max(120),
  gender: z.enum(['female', 'male', 'other']),
  countryCode: z.string().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase()),
  phone: z.string().min(3).max(40),
  messengerType: z.string().min(1).max(20),
  messengerId: z.string().min(1).max(120),
  email: optText(200),
  birthDate: ymd,
  memo: optText(2000),
  /** 외국인(countryCode≠KR) 병원 접수용 여권번호 — 선택, 폼과 같은 규칙(영문·숫자 5~15자)으로 서버가 정규화 */
  passportNo: optText(40),
});
export type BookingDraftInput = z.infer<typeof BookingDraftSchema>;

/** 카드·API 가 쓰는 확정 초안 (병원 id 확정) */
export type BookingDraft = BookingDraftInput & { hospitalId: string; hospitalName: string };
export type BookingIssue = 'window' | SlotIssue;
export type BookingPayload = { draft: BookingDraft; issues: BookingIssue[]; hoursText: string | null };

export type ClinicRef = { hospitalId: string; hospitalName: string; title: string; hours: WeeklyHours | null; hoursText: string | null };

const norm = (s: string): string => s.toLowerCase().replace(/[\s()（）·.,'"]+/g, '');

/** 모델 출력(raw JSON) → 검증 + DATA 병원과 짝 맞추기 + 일시 경고. 병원을 못 찾으면 null(카드 없음) */
export function resolveBookingDraft(raw: unknown, ctx: { clinics: ClinicRef[]; holidays?: ReadonlySet<string>; now?: Date }): BookingPayload | null {
  const parsed = BookingDraftSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  const want = norm(d.hospital);
  const clinic =
    ctx.clinics.find((c) => norm(c.hospitalName) === want || norm(c.title) === want) ??
    ctx.clinics.find((c) => want.includes(norm(c.hospitalName)) || want.includes(norm(c.title)) || norm(c.hospitalName).includes(want) || norm(c.title).includes(want));
  if (!clinic) return null;
  const now = ctx.now ?? new Date();
  const issues: BookingIssue[] = [];
  // 오늘보다 앞선 날짜는 '지난 날짜', 오늘·내일과 3개월 밖은 '예약 가능 기간 밖'
  if (/^\d{4}-\d{2}-\d{2}$/.test(d.visitYmd) && d.visitYmd < seoulTodayYmd(now)) issues.push('past');
  else if (!isWithinBookingWindow(d.visitYmd, now)) issues.push('window');
  else {
    const slot = checkVisitSlot(clinic.hours, d.visitYmd, d.visitTime, ctx.holidays ?? new Set(), now);
    if (slot) issues.push(slot);
  }
  return { draft: { ...d, hospitalId: clinic.hospitalId, hospitalName: clinic.hospitalName }, issues, hoursText: clinic.hoursText };
}

export type MemberProfile = {
  name?: string | null; gender?: string | null; countryCode?: string | null; phone?: string | null;
  messengerType?: string | null; messengerId?: string | null; email?: string | null; birthDate?: string | null;
};

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** 접수 완료 표시 — 카드 전송이 성공하면 클라이언트가 이 기호로 시작하는 assistant 메시지를 대화에 남기고, 서버는 그걸로 접수 상태를 안다 */
export const BOOKING_SENT_MARK = '✅';
export const BOOKING_SENT_RE = /✅[^\n]*?(GU-\d{8}-\d{4})/;

/** 대화의 assistant 메시지에서 접수 완료 번호를 찾는다 (없으면 null) */
export function findSentInvoiceNo(messages: Array<{ role: string; content: string }>): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    const hit = BOOKING_SENT_RE.exec(m.content);
    if (hit?.[1]) return hit[1];
  }
  return null;
}

/** 시스템 프롬프트의 BOOKING 절 — 예약 의도가 있을 때만 넣는다 */
export function bookingPrompt(opts: { todayYmd: string; member: boolean; profile: MemberProfile | null; sentInvoiceNo?: string | null }): string {
  const weekday = WEEKDAY[new Date(`${opts.todayYmd}T00:00:00Z`).getUTCDay()] ?? '';
  // 12:00 KST 로 잡아 서울 날짜가 todayYmd 와 같게 — 예약 가능 기간(오늘 포함 3일째 ~ 오늘+3개월)
  const win = bookingWindow(new Date(`${opts.todayYmd}T03:00:00Z`));
  const p = opts.profile;
  const profileLines = p
    ? Object.entries({ name: p.name, gender: p.gender, countryCode: p.countryCode, phone: p.phone, messenger: p.messengerType && p.messengerId ? `${p.messengerType} ${p.messengerId}` : null, email: p.email, birthDate: p.birthDate })
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    : '';
  if (opts.sentInvoiceNo) {
    return `BOOKING STATUS: the user's clinic visit request was already SENT (request number ${opts.sentInvoiceNo}; the line starting with ✅ in the conversation is the receipt). It is now waiting for the clinic to confirm the date and time; the user will get a confirmation email with a QR code, and can see progress on their My Page.
- If the user asks whether it is booked: say clearly that the request is received (number ${opts.sentInvoiceNo}) and the clinic's confirmation is pending — never say it is confirmed, and never ask them to send again.
- If they want to change the date/time or details: say the concierge will adjust it and invite them to leave the change via the inquiry/chat button (do not output a new <booking> block for the same visit).
- Only if they want a DIFFERENT visit (another clinic or a separate appointment) start a new request following the collection rules and the <booking> block format.`;
  }
  return `BOOKING (clinic visit request) — the user wants to reserve a clinic visit. Today in Korea: ${opts.todayYmd} (${weekday}).
- Collect what is still missing, one or two items per turn, conversationally (never dump a long form): the clinic (one from DATA — if several fit, ask which), preferred date (Korea time; bookable only from ${win.min} — the day after tomorrow, the 3rd day counting today, so today and tomorrow are not available — up to ${win.max}; if they ask for an earlier date, say politely that clinics need time to confirm and offer ${win.min} or later) and time (24-hour) that fits that clinic's 진료시간 in DATA (avoid closed days, lunch and holidays; if the wish conflicts, propose the nearest option), full name, gender (female/male/other), nationality as a 2-letter country code, phone with country code, messenger app (${MESSENGERS.join(', ')}) and ID, date of birth, email (optional), and a one-line note of what they want (memo).
- Reuse anything already given anywhere in the conversation${p ? ' or in MEMBER PROFILE' : ''}; never ask twice. Resolve relative dates ("next Tuesday", "来週の火曜日") to an exact date and say it back.
- If countryCode is not KR, also ask for the passport number (clinics need it to register international patients; letters and digits exactly as printed in the passport, no spaces). Korean nationals (KR): do not ask, leave passportNo empty.
${p ? `- MEMBER PROFILE (logged-in user — use these unless the user says they differ): ${profileLines || '(empty)'}\n` : opts.member ? '' : '- The user is not signed in. Collect the details anyway; the card will ask them to sign in before sending (their draft is kept).\n'}- STATUS LINE: start every booking-related reply with one short line that states the current state in the user's language, so the user is never unsure. Exactly one of: (a) "collecting — still needed: <items>" while anything is missing; (b) "NOT sent yet — press the send button on the card below to submit" when the card is shown; (c) only after a ✅ receipt line exists: "sent — waiting for the clinic". Never say or imply that the visit is booked, reserved, confirmed or "almost done".
- Once every required item is known, write the status line (b), a short summary, and then append this block as the very last line (machine-read, hidden from the user; one line of JSON, no comments, no code fence):
<booking>{"hospital":"<exact clinic name from DATA>","visitYmd":"YYYY-MM-DD","visitTime":"HH:mm","name":"","gender":"female|male|other","countryCode":"XX","phone":"","messengerType":"WhatsApp","messengerId":"","email":"","birthDate":"YYYY-MM-DD","memo":"","passportNo":""}</booking>
- Mention the card or the send button ONLY in a reply that ends with that block. If something is still missing, ask for it and say nothing about a card.
- Every time the user asks whether it is booked, asks to send, or changes a detail, and all items are known, output the block again (the card reappears at the bottom) with status line (b). The block is harmless to repeat.
- Pressing the button sends a visit REQUEST; the clinic confirms the final date and time and the user then gets a confirmation email with a QR code. Never invent availability.`;
}
