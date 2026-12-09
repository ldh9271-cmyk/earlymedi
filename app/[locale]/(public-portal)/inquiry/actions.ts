'use server';

import { cookies } from 'next/headers';
import { isWithinBookingWindow } from '@/lib/booking/window';
import 'server-only';
import { eq, and, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db/client';
import { organizations } from '@/drizzle/schema/organizations';
import { channels } from '@/drizzle/schema/channels';
import { conversations } from '@/drizzle/schema/conversations';
import { messages } from '@/drizzle/schema/messages';
import { auditLogs } from '@/drizzle/schema/audit';
import { detectLocale } from '@/lib/ai/translation';
import { notifyInquiryEvent } from '@/lib/notify/admin-alert';
import { createSupabaseServerClient } from '@/lib/auth/supabase-server';
import { isValidPassportNo, maskPassportNo, normalizePassportNo } from '@/lib/hospital-visit/passport';
import { createHospitalVisitRequest } from '@/lib/hospital-visit/service';
import { REF_COOKIE } from '@/lib/referral/service';

/**
 * Public inquiry intake — no Supabase session, no RLS context.
 *
 * Routing: every submission lands in the intake agency's inbox. The
 * intake agency is configured via env (INTAKE_AGENCY_ORG_ID); if
 * unset, we pick the first agency org we find. The submission appears
 * as a synthetic 'web' channel conversation alongside KakaoTalk /
 * WeChat threads — same inbox UI, same AI translation pipeline.
 *
 * Bot-protection (rate limits, captcha) is left to a reverse-proxy
 * layer (Vercel Edge Config / Cloudflare). For now we trust the form
 * and rely on Supabase Auth never being a target of these requests.
 */

const InputSchema = z.object({
  locale: z.enum(['kr', 'en', 'zh', 'ja', 'ru', 'vi']),
  hospitalId: z.string().uuid().nullable(),
  // Display name carried alongside the UUID so the inbox can show
  // "관심 병원: 세라성형외과의원" instead of a raw 8e5b... UUID.
  // Optional and capped — if missing or wrong we just fall through.
  hospitalName: z.string().max(200).nullable().optional(),
  name: z.string().min(1).max(120),
  countryCode: z.string().length(2),
  contact: z.string().min(1).max(200),
  // 환자 CRM 등록 시 생년월일까지 자동 이관되도록 리드에 실어 보낸다.
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  interests: z.array(z.string()).max(20),
  memo: z.string().max(4000),
  // 병원 진료 예약 요청(관심 병원 선택 시) — 아래 전부 필수. 일반 문의면 선택.
  gender: z.enum(['female', 'male', 'other']).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  messengerType: z.string().max(20).nullable().optional(),
  messengerId: z.string().max(120).nullable().optional(),
  email: z.string().max(200).nullable().optional(),
  visitYmd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  visitTime: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  // 외국인 환자 여권번호(병원 진료 예약) — 선택. 서버가 정규화·형식 검사, 저장은 암호화(lib/hospital-visit/service)
  passportNo: z.string().max(40).nullable().optional(),
});

export type PublicInquiryInput = z.infer<typeof InputSchema>;
export type PublicInquiryResult =
  | { ok: true; conversationId: string; invoiceNo?: string }
  | { ok: false; error: string };

async function resolveIntakeOrgId(): Promise<string | null> {
  const envOverride = process.env.INTAKE_AGENCY_ORG_ID;
  if (envOverride) return envOverride;

  // Fall back to the first agency org. Deterministic order: by creation
  // date ascending so the founder agency wins on a fresh install.
  const [first] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.accountType, 'agency'))
    .orderBy(sql`${organizations.createdAt} asc`)
    .limit(1);
  return first?.id ?? null;
}

/**
 * Ensures a synthetic "web inquiry" channel exists for the intake org
 * so the inbox can classify these conversations as a distinct source
 * (filterable in the channel picker, separate webhook/sync metadata).
 */
async function ensureWebInquiryChannel(orgId: string): Promise<string> {
  const [existing] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.organizationId, orgId),
        eq(channels.kind, 'web'),
        eq(channels.externalAccountId, 'public-inquiry-form'),
      ),
    )
    .limit(1);
  if (existing) return existing.id;

  const [created] = await db
    .insert(channels)
    .values({
      organizationId: orgId,
      kind: 'web',
      displayName: '환자 포털 1:1 문의',
      externalAccountId: 'public-inquiry-form',
      status: 'connected',
      lastSyncAt: new Date(),
    })
    .returning({ id: channels.id });
  if (!created) throw new Error('channel_create_failed');
  return created.id;
}

export async function submitPublicInquiryAction(
  raw: PublicInquiryInput,
): Promise<PublicInquiryResult> {
  const input = InputSchema.parse(raw);
  // 외국인 환자 여권번호(병원 진료 예약) — 정규화 뒤 형식이 틀리면 접수하지 않는다. 저장은 암호화(createHospitalVisitRequest)
  const passportNo = normalizePassportNo(input.passportNo);
  if (passportNo && !isValidPassportNo(passportNo)) return { ok: false, error: '여권번호 형식이 올바르지 않습니다 (영문·숫자 5~15자).' };
  const reserveMode = Boolean(input.hospitalId);
  if (reserveMode && (!input.gender || !input.phone?.trim() || !input.messengerType || !input.messengerId?.trim() || !input.birthDate || !input.visitYmd || !input.visitTime || !input.memo.trim())) {
    return { ok: false, error: '예약 요청에는 이름·성별·국가·전화번호·메신저·생년월일·희망 예약 일시·문의 내용이 모두 필요합니다.' };
  }
  // 예약 모드는 회원만 (2026-10-13 사용자 결정)
  if (reserveMode) {
    let uid: string | null = null;
    try { const { data: auth } = await createSupabaseServerClient().auth.getUser(); uid = auth.user?.id ?? null; } catch { uid = null; }
    if (!uid) return { ok: false, error: '예약은 회원만 할 수 있습니다. 가입 또는 로그인 후 이용해 주세요. Bookings are for members only — please sign up or sign in.' };
  }
  // 예약 가능 기간: 오늘 포함 3일째 ~ 오늘 + 3개월 (lib/booking/window) — 예약 팝업·주문 API 와 같은 규칙
  if (input.visitYmd && !isWithinBookingWindow(input.visitYmd)) {
    return { ok: false, error: '예약은 모레(오늘 포함 3일째)부터 3개월 이내 날짜만 가능합니다. Bookings can be made from the day after tomorrow, up to 3 months ahead.' };
  }

  // 1. Decide which agency receives this inquiry.
  const intakeOrgId = await resolveIntakeOrgId();
  if (!intakeOrgId) {
    return {
      ok: false,
      error: '아직 협력 Agency가 등록되지 않았습니다. 잠시 후 다시 시도해 주세요.',
    };
  }

  // 2. Get-or-create the "web" channel for that org.
  const channelId = await ensureWebInquiryChannel(intakeOrgId);

  // 3. Build the conversation + first message body.
  //    threadId is unique per submission (we don't want to merge
  //    different inquiries by the same person into one conversation).
  const threadId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const interestsLine = input.interests.length > 0
    ? `\n관심 분야: ${input.interests.join(', ')}`
    : '';
  // Prefer the human-readable name; fall back to the UUID, and finally
  // to "선택 안 함" so the inbox always has something meaningful to show.
  const hospitalLine = input.hospitalName
    ? `\n관심 병원: ${input.hospitalName}`
    : input.hospitalId
      ? `\n관심 병원 ID: ${input.hospitalId}`
      : `\n관심 병원: (선택 안 함)`;
  const dobLine = input.birthDate ? `\n생년월일: ${input.birthDate}` : '';
  const genderKo = input.gender === 'female' ? '여성' : input.gender === 'male' ? '남성' : input.gender === 'other' ? '기타' : '';
  const reserveLines = [
    genderKo ? `\n성별: ${genderKo}` : '',
    input.phone ? `\n전화: ${input.phone}` : '',
    input.messengerId ? `\n메신저: ${input.messengerType ?? ''} ${input.messengerId}` : '',
    input.email ? `\n이메일: ${input.email}` : '',
    passportNo ? `\n여권번호: ${maskPassportNo(passportNo)}` : '',
    input.visitYmd ? `\n희망 예약: ${input.visitYmd} ${input.visitTime ?? ''}` : '',
  ].join('');
  const composedBody =
    `[환자 포털 문의 · ${input.locale.toUpperCase()}]\n` +
    `이름: ${input.name} (${input.countryCode})\n` +
    `연락처: ${input.contact}${reserveLines}${dobLine}${interestsLine}${hospitalLine}\n\n` +
    `${input.memo || '(별도 메모 없음)'}`;

  // 3.5 Resolve patient language BEFORE inserting the conversation. The
  //    old code blindly used the UI locale ("/kr/inquiry → ko"), which
  //    silently broke outbound auto-translate for Chinese patients who
  //    happened to land on the Korean form — the agent's Korean reply
  //    went out untranslated because contactLocale='ko' meant
  //    "patient is also Korean → skip translation".
  //
  //    Resolution order, strongest signal first:
  //      1. detectLocale(memo) — if the body is long enough to classify
  //         confidently (not 'other'), trust it. This catches Chinese
  //         patients filling the KR form in Chinese characters.
  //      2. countryCode mapping — for short bodies ("hello"), infer
  //         from nationality. CN/HK/TW/MO → zh, JP → ja, KR → ko.
  //      3. UI locale — last-resort fallback for ambiguous Western
  //         countries (US/EU/etc).
  const detected = detectLocale(input.memo);
  const inferFromCountry = (): string | null => {
    const cc = input.countryCode.toUpperCase();
    if (cc === 'CN' || cc === 'HK' || cc === 'TW' || cc === 'MO') return 'zh';
    if (cc === 'JP') return 'ja';
    if (cc === 'KR') return 'ko';
    return null;
  };
  const uiFallback = input.locale === 'kr' ? 'ko' : input.locale;
  const contactLocale =
    detected !== 'other' ? detected : inferFromCountry() ?? uiFallback;
  const bodyLocale = detected === 'other' ? contactLocale : detected;

  // 4. Insert conversation + message + audit log in one transaction-ish
  //    sequence. Drizzle's HTTP driver doesn't expose proper
  //    transactions, but the ordering is fine: conversation first,
  //    then dependent message.
  // 로그인 회원이면 계정을 함께 남긴다 — 운영자가 답변·견적 인보이스(/master/orders) 발행 때 이메일을 바로 쓰게 (2026-10-11)
  let memberId: string | null = null; let memberEmail: string | null = null;
  try {
    const { data: auth } = await createSupabaseServerClient().auth.getUser();
    memberId = auth.user?.id ?? null; memberEmail = auth.user?.email ?? null;
  } catch { /* 비로그인 */ }

  const [conv] = await db
    .insert(conversations)
    .values({
      organizationId: intakeOrgId,
      channelId,
      externalThreadId: threadId,
      contactDisplayName: input.name,
      contactExternalId: input.contact,
      contactCountryCode: input.countryCode,
      contactLocale,
      stage: 'lead',
      priority: 'normal',
      unreadCount: 1,
      lastInboundAt: new Date(),
    })
    .returning({ id: conversations.id });
  if (!conv) return { ok: false, error: 'conversation_create_failed' };

  await db.insert(messages).values({
    organizationId: intakeOrgId,
    conversationId: conv.id,
    direction: 'inbound',
    senderRole: 'patient',
    contentType: 'text',
    body: memberEmail ? `${composedBody}\n\n[회원 계정] ${memberEmail}` : composedBody,
    bodyLocale,
    sentAt: new Date(),
    status: 'delivered',
    metadata: {
      source: 'public_inquiry',
      portalLocale: input.locale,
      countryCode: input.countryCode,
      contact: input.contact,
      birthDate: input.birthDate ?? undefined,
      interests: input.interests,
      hospitalId: input.hospitalId ?? undefined,
      hospitalName: input.hospitalName ?? undefined,
      memberId: memberId ?? undefined,
      memberEmail: memberEmail ?? undefined,
      passportMasked: passportNo ? maskPassportNo(passportNo) : undefined,
    },
  });

  // 병원 진료 예약 요청 — 무료 주문(hospital_visit)을 만들어 마이페이지·확정·QR 흐름에 태운다.
  let invoiceNo: string | undefined;
  if (reserveMode && input.hospitalId) {
    let userId: string | null = null; let userEmail: string | null = null;
    try {
      const { data: auth } = await createSupabaseServerClient().auth.getUser();
      userId = auth.user?.id ?? null; userEmail = auth.user?.email ?? null;
    } catch { /* 비로그인 */ }
    try {
      const r = await createHospitalVisitRequest({
        locale: input.locale, hospitalId: input.hospitalId, hospitalName: input.hospitalName ?? '병원', name: input.name,
        gender: input.gender ?? '', countryCode: input.countryCode, phone: input.phone ?? '', messengerType: input.messengerType ?? '', messengerId: input.messengerId ?? '',
        email: input.email ?? null, birthDate: input.birthDate ?? '', visitYmd: input.visitYmd ?? '', visitTime: input.visitTime ?? '', memo: input.memo, interests: input.interests,
        passportNo, conversationId: conv.id, userId, userEmail, refCode: cookies().get(REF_COOKIE)?.value ?? null,
      });
      invoiceNo = r.invoiceNo;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '예약 요청을 만들지 못했습니다.' };
    }
  }

  // 운영자 텔레그램 알림 — 문의 DB 정보 그대로. 실패해도 접수는 성공 처리.
  await notifyInquiryEvent({
    locale: input.locale,
    name: input.name,
    countryCode: input.countryCode,
    contact: input.contact,
    birthDate: input.birthDate,
    interests: input.interests,
    hospitalName: input.hospitalName ?? (input.hospitalId ? `ID ${input.hospitalId}` : null),
    memo: input.memo,
    extra: [
      ...(genderKo ? [`성별: ${genderKo}`] : []),
      ...(input.phone ? [`전화: ${input.phone}`] : []),
      ...(input.messengerId ? [`메신저: ${input.messengerType ?? ''} ${input.messengerId}`] : []),
      ...(input.email ? [`이메일: ${input.email}`] : []),
      ...(input.visitYmd ? [`희망 예약: ${input.visitYmd} ${input.visitTime ?? ''}`] : []),
      ...(invoiceNo ? [`🏥 진료 예약 요청 ${invoiceNo} → /master/orders 에서 병원 확인 후 '예약 확정'`] : []),
    ],
  }).catch(() => false);

  await db.insert(auditLogs).values({
    organizationId: intakeOrgId,
    actorUserId: null,
    action: 'create',
    entityType: 'conversation',
    entityId: conv.id,
    diff: {
      source: 'public_inquiry',
      portalLocale: input.locale,
      countryCode: input.countryCode,
    },
    metadata: { contact: input.contact },
  });

  return { ok: true, conversationId: conv.id, invoiceNo };
}
