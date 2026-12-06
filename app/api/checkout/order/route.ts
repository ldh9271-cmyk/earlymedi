import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db/client';
import { checkoutOrders } from '@/drizzle/schema/checkout-orders';
import { partnerListings } from '@/drizzle/schema/partner-listings';
import { createSupabaseServerClient } from '@/lib/auth/supabase-server';
import { cookies } from 'next/headers';
import { attributeUser, getAttribution, REF_COOKIE } from '@/lib/referral/service';
import { notifyOrderEvent } from '@/lib/notify/admin-alert';
import { RESERVE_DEPOSIT_WON } from '@/lib/checkout/constants';
import { isRequestCategory, travelSubOf } from '@/lib/stay/request';
import { isWithinBookingWindow } from '@/lib/booking/window';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;

/**
 * 예약 팝업 인보이스 발행 / 입금 신고.
 *
 * POST  — '결제하기' 시점에 인보이스를 발행하고 번호를 돌려준다.
 *         status=issued (아직 입금 전, 알리페이 QR 노출 단계).
 * PATCH — '결제를 완료했어요' 시점에 status=reported 로 올린다.
 *         이는 게스트의 자기신고이므로 실제 입금 확인은 관리자가
 *         알리페이 정산과 대조해 paid 로 올린다.
 *
 * 결제 금액 = 정액 예약금(RESERVE_DEPOSIT_WON)만. 상품가(단가 × 인원)는
 * 참고용으로 subtotal 에 기록하고, 잔금은 방문 당일 현장 결제가 원칙.
 * 예약금 확인 후 컨시어지가 가능 여부를 확정한다 (founder 2026-09-01).
 * 금액은 클라이언트 값을 믿지 않고 서버에서 계산한다.
 */

const CreateSchema = z.object({
  locale: z.string().max(5),
  listingSlug: z.string().max(200).nullable().optional(),
  listingTitle: z.string().min(1).max(300),
  interestKey: z.string().max(80).nullable().optional(),
  reserveDate: z.string().min(1).max(120),
  reserveYmd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  reserveTime: z.string().min(1).max(60),
  guests: z.number().int().min(1).max(20),
  unitPriceWon: z.number().int().min(0).max(2_000_000_000),
  /** 예약 시 수집한 연락처 (구글 가입 등 계정에 연락 수단이 없는 회원). */
  contact: z
    .object({
      countryCode: z.string().max(2).nullable(),
      phone: z.string().max(40).nullable(),
      messengerKind: z.string().max(20).nullable(),
      messengerId: z.string().max(100).nullable(),
    })
    .nullable()
    .optional(),
});

const PatchSchema = z.object({
  invoiceNo: z.string().min(3).max(40),
});

/** GU-20260727-4821 — 날짜 + 4자리 난수. */
function makeInvoiceNo(): string {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const rand = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  return `GU-${ymd}-${rand}`;
}

export async function POST(req: Request): Promise<NextResponse> {
  let input: z.infer<typeof CreateSchema>;
  try {
    input = CreateSchema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  // 로그인 상태면 인보이스를 계정에 묶어 마이페이지에서 조회 가능하게 한다.
  // 클라이언트가 보낸 id 를 믿지 않고 쿠키 세션에서 직접 읽는다.
  let userId: string | null = null;
  let userEmail: string | null = null;
  // 연락처: 예약 폼에서 이번에 받은 값 우선, 없으면 계정 메타데이터
  // (가입 폼 입력분)로 채운다 — 관리자가 주문만 보고 연락할 수 있게.
  let contact = {
    countryCode: input.contact?.countryCode ?? null,
    phone: input.contact?.phone ?? null,
    messengerKind: input.contact?.messengerKind ?? null,
    messengerId: input.contact?.messengerId ?? null,
  };
  try {
    const supabase = createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    userId = data.user?.id ?? null;
    userEmail = data.user?.email ?? null;
    const um = (data.user?.user_metadata ?? {}) as {
      country_code?: string; phone?: string; messenger_kind?: string; messenger_id?: string;
    };
    contact = {
      countryCode: contact.countryCode ?? um.country_code ?? null,
      phone: contact.phone ?? um.phone ?? null,
      messengerKind: contact.messengerKind ?? um.messenger_kind ?? null,
      messengerId: contact.messengerId ?? um.messenger_id ?? null,
    };
  } catch {
    /* 세션 조회 실패 = 비회원 취급 */
  }
  // 회원만 예약 (2026-10-13 사용자 결정) — 결제 팝업도 비회원은 가입 페이지로 보낸다
  if (!userId) return NextResponse.json({ error: 'login_required' }, { status: 401 });

  // 예약 가능 기간: 오늘 포함 3일째 ~ 오늘 + 3개월 (lib/booking/window)
  if (input.reserveYmd && !isWithinBookingWindow(input.reserveYmd)) return NextResponse.json({ error: 'date_out_of_range' }, { status: 400 });

  // 추천 QR 로 들어온 계정이면 귀속을 기록하고 주문에 파트너를 남긴다.
  // 수당 원장은 여기서 만들지 않는다 — 운영자가 시술·투어 완료를 확인한
  // 뒤 /master/partners 에서 실적으로 확정한다.
  let partnerId: string | null = null;
  let distributorId: string | null = null;
  if (userId) {
    try {
      const refCode = cookies().get(REF_COOKIE)?.value;
      if (refCode) await attributeUser(userId, refCode, 'checkout');
      const att = await getAttribution(userId);
      if (att) { partnerId = att.partnerId; distributorId = att.distributorId; }
    } catch {
      /* 귀속 실패가 인보이스 발행을 막지 않는다 */
    }
  }

  // 예약금 모드 여부 — 여행 패키지는 기존 전액 결제 유지 (founder).
  // 카테고리는 클라이언트를 믿지 않고 리스팅에서 서버가 직접 판별한다.
  let useDeposit = false;
  if (input.listingSlug) {
    try {
      const [listing] = await db
        .select({ category: partnerListings.category, details: partnerListings.details })
        .from(partnerListings)
        .where(eq(partnerListings.slug, input.listingSlug))
        .limit(1);
      // 호텔·예약 요청 카테고리·자유여행은 가격 미표시(또는 안내용)·문의 전용 — 옛 클라이언트가 호출해도 인보이스를 내지 않는다 (2026-10-11)
      if (listing && (isRequestCategory(listing.category) || travelSubOf(listing.category, listing.details) === 'free')) return NextResponse.json({ error: 'inquiry_only' }, { status: 400 });
      useDeposit = !!listing && listing.category !== 'travel_package';
    } catch {
      /* 조회 실패 시 기존 전액 결제로 폴백 */
    }
  }

  // 예약금 모드: subtotal = 상품가(현장 결제 예정), total = 예약금.
  // 전액 모드(여행): 기존대로 상품가 + 10% 수수료.
  const subtotal = input.unitPriceWon * input.guests;
  const serviceFee = useDeposit ? 0 : Math.round((subtotal * 0.1) / 1000) * 1000;
  const total = useDeposit ? RESERVE_DEPOSIT_WON : subtotal + serviceFee;

  // 번호 충돌 시 재시도 (같은 날 4자리 난수라 드물게 겹칠 수 있음)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const invoiceNo = makeInvoiceNo();
    try {
      const [row] = await db
        .insert(checkoutOrders)
        .values({
          invoiceNo,
          locale: input.locale,
          listingSlug: input.listingSlug ?? null,
          listingTitle: input.listingTitle,
          interestKey: input.interestKey ?? null,
          reserveDate: input.reserveDate,
          reserveYmd: input.reserveYmd ?? null,
          reserveTime: input.reserveTime,
          guests: input.guests,
          unitPriceWon: input.unitPriceWon,
          subtotalWon: subtotal,
          serviceFeeWon: serviceFee,
          totalWon: total,
          userId,
          userEmail,
          partnerId,
          distributorId,
          meta: {
            ua: req.headers.get('user-agent') ?? '',
            ...(useDeposit ? { depositWon: RESERVE_DEPOSIT_WON, payOnSiteWon: subtotal } : {}),
            ...(contact.phone || contact.messengerId || contact.countryCode
              ? {
                  contactCountry: contact.countryCode ?? undefined,
                  contactPhone: contact.phone ?? undefined,
                  contactMessenger: contact.messengerId
                    ? ((contact.messengerKind ? contact.messengerKind + ' ' : '') + contact.messengerId)
                    : undefined,
                }
              : {}),
          },
        })
        .returning({ id: checkoutOrders.id, invoiceNo: checkoutOrders.invoiceNo });
      if (!row) return NextResponse.json({ error: 'insert_failed' }, { status: 502 });
      // 운영자 텔레그램 알림 — 실패해도 발행 흐름에 영향 없음
      await notifyOrderEvent('issued', {
        invoiceNo: row.invoiceNo, listingTitle: input.listingTitle, totalWon: total,
        guests: input.guests, reserveDate: input.reserveDate, reserveTime: input.reserveTime,
        userEmail, locale: input.locale,
        contact: [
          contact.phone,
          contact.messengerId
            ? (contact.messengerKind ? contact.messengerKind + ' ' : '') + contact.messengerId
            : null,
          contact.countryCode,
        ].filter(Boolean).join(' · ') || null,
        extra: useDeposit
          ? `예약금 인보이스 — 현장결제 예정 ₩${subtotal.toLocaleString('ko-KR')} · 입금 확인 후 가능 여부 확정 필요`
          : null,
      }).catch(() => false);
      return NextResponse.json({
        ok: true,
        invoiceNo: row.invoiceNo,
        subtotal,
        serviceFee,
        total,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('duplicate') && !msg.includes('unique')) {
        return NextResponse.json({ error: 'insert_failed' }, { status: 502 });
      }
    }
  }
  return NextResponse.json({ error: 'invoice_no_collision' }, { status: 503 });
}

export async function PATCH(req: Request): Promise<NextResponse> {
  let input: z.infer<typeof PatchSchema>;
  try {
    input = PatchSchema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }
  try {
    const [order] = await db
      .select({
        id: checkoutOrders.id, userId: checkoutOrders.userId,
        listingTitle: checkoutOrders.listingTitle, totalWon: checkoutOrders.totalWon,
        userEmail: checkoutOrders.userEmail,
      })
      .from(checkoutOrders)
      .where(eq(checkoutOrders.invoiceNo, input.invoiceNo))
      .limit(1);
    if (!order) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    // 계정에 묶인 인보이스는 본인만 상태를 바꿀 수 있다
    if (order.userId) {
      const supabase = createSupabaseServerClient();
      const { data } = await supabase.auth.getUser();
      if (data.user?.id !== order.userId) {
        return NextResponse.json({ error: 'forbidden' }, { status: 403 });
      }
    }
    await db
      .update(checkoutOrders)
      .set({ status: 'reported', reportedAt: new Date(), updatedAt: new Date() })
      .where(eq(checkoutOrders.id, order.id));
    await notifyOrderEvent('reported', {
      invoiceNo: input.invoiceNo, listingTitle: order.listingTitle,
      totalWon: order.totalWon, userEmail: order.userEmail,
    }).catch(() => false);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'update_failed' }, { status: 502 });
  }
}
