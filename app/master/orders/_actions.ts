'use server';

import 'server-only';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { createSupabaseServerClient } from '@/lib/auth/supabase-server';
import { isMasterEmail } from '@/lib/auth/master';
import { db } from '@/lib/db/client';
import { checkoutOrders } from '@/drizzle/schema/checkout-orders';
import { notifyOrderEvent } from '@/lib/notify/admin-alert';
import { fill, sendPushToUser } from '@/lib/push/expo';
import { onTripOrderPaid } from '@/lib/ai/trip-workflow';
import { declareFinalAmount, masterSetSettlementStatus, type SettlementStatus } from '@/lib/voucher/settlement';
import { refundAndCancel } from '@/lib/refund/service';
import { confirmHospitalVisit } from '@/lib/hospital-visit/service';
import { onRegistryAgencyPaid } from '@/lib/registry/agency';
import { issueQuoteInvoice } from '@/lib/quote/service';
import { convertStayRequestToQuote } from '@/lib/stay/request';
import { PUBLIC_LOCALES, type PublicLocale } from '@/lib/i18n/locales';
import {
  accrueOrderTravelMargin,
  reverseOrder,
  settleOrderHospitalFeeActual,
  stampOrderHospitalFee,
} from '@/lib/referral/service';

/**
 * 인보이스 상태 전환 — 마스터 전용.
 *
 * 입금 확인(paid)은 알리페이 정산과 대조한 뒤 사람이 누르는 동작이다.
 * 게스트의 '결제를 완료했어요'(reported)만으로는 확정하지 않는다.
 */

async function assertMaster(): Promise<void> {
  const supabase = createSupabaseServerClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) redirect('/login');
  if (!isMasterEmail(auth.user.email ?? '')) redirect('/select-org');
}

/**
 * 처리 뒤 돌아갈 곳 — 상세 페이지(/master/orders/[id])의 폼은 <ReturnTo /> 숨은 필드로 자기 경로를
 * 보내므로 그 페이지로, 아니면 목록으로. ok/error 쿼리는 두 페이지가 똑같이 읽는다.
 */
function back(formData: FormData, query = ''): never {
  const to = String(formData.get('returnTo') ?? '');
  const base = /^\/master\/orders\/[A-Za-z0-9-]+$/.test(to) ? to : '/master/orders';
  redirect(`${base}${query}`);
}

/**
 * 취소·환불 확정 — 결제(paid) 주문. 토스 결제는 취소 API 로 원결제수단(카드·카카오페이 등)에
 * 환불되고, 알리페이 QR 은 수동 송금 표식만 남는다. 마진 원장 환수 + 고객 이메일.
 */
export async function refundCancelOrderAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const refundWon = Math.round(Number(String(formData.get('refundWon') ?? '0').replace(/[^\d]/g, '')));
  const note = String(formData.get('note') ?? '').trim() || null;
  if (!id) back(formData, '?error=missing_id');
  if (!Number.isFinite(refundWon) || refundWon < 0) back(formData, `?error=${encodeURIComponent('환불 금액이 올바르지 않습니다')}`);
  const r = await refundAndCancel(id, { refundWon, note });
  if (!r.ok) back(formData, `?error=${encodeURIComponent(r.error)}`);
  revalidatePath('/master/orders');
  back(formData, `?ok=${encodeURIComponent(r.method === 'toss' ? `토스 환불 ₩${r.refundWon.toLocaleString('ko-KR')} 완료` : r.method === 'alipay_manual' ? `취소됨 — 알리페이 ₩${r.refundWon.toLocaleString('ko-KR')} 수동 송금 필요` : '취소됨 (환불 없음)')}`);
}

/** QR 3자 검증 정산 상태 전환 — 이의 조정 후 확정, 수수료 청구/입금 표시, 되돌리기. */
export async function setMerchantSettlementStatusAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const status = String(formData.get('status') ?? '') as SettlementStatus;
  if (!id || !['declared', 'confirmed', 'disputed', 'invoiced', 'paid'].includes(status)) back(formData, '?error=bad_settlement_status');
  const row = await masterSetSettlementStatus(id, status);
  if (!row) back(formData, `?error=${encodeURIComponent('정산 기록이 없는 주문입니다')}`);
  revalidatePath('/master/orders');
  back(formData);
}

/** 가맹점이 금액을 안 넣었을 때 운영자가 대신 최종 결제금액을 기록/정정. */
export async function masterDeclareSettlementAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const amount = Math.round(Number(String(formData.get('finalAmountWon') ?? '').replace(/[^\d]/g, '')));
  if (!id) back(formData, '?error=missing_id');
  if (!Number.isFinite(amount) || amount < 0) back(formData, `?error=${encodeURIComponent('최종 결제금액을 입력해 주세요')}`);
  const [order] = await db.select().from(checkoutOrders).where(eq(checkoutOrders.id, id)).limit(1);
  if (!order) back(formData, '?error=not_found');
  const r = await declareFinalAmount(order, { id: 'master', name: '글로우업투어 운영', isMaster: true }, { finalAmountWon: amount, note: String(formData.get('note') ?? '') || null });
  if (!r.ok) {
    const msg: Record<string, string> = { not_checked_in: '방문 확인(QR 스캔)이 먼저 필요합니다', locked: '이미 청구·입금된 건입니다', not_paid: '결제 완료 주문만 가능합니다', cancelled: '취소된 주문입니다', bad_amount: '금액이 올바르지 않습니다', forbidden: '권한이 없습니다' };
    back(formData, `?error=${encodeURIComponent(msg[r.reason] ?? r.reason)}`);
  }
  revalidatePath('/master/orders');
  back(formData);
}

export async function markOrderPaidAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  if (!id) back(formData, '?error=missing_id');
  try {
    await db
      .update(checkoutOrders)
      .set({ status: 'paid', paidAt: new Date(), updatedAt: new Date() })
      .where(eq(checkoutOrders.id, id));
    // 파트너 귀속 회원: 여행 패키지면 판매금액 마진을 적립하고, 의료상품이면
    // 진료과·요율만 스탬프한다 — 수수료 원장은 병원 실결제액 확정 시 생성
    await accrueOrderTravelMargin(id).catch(() => 0);
    await stampOrderHospitalFee(id).catch(() => false);
    const [o] = await db
      .select({
        invoiceNo: checkoutOrders.invoiceNo, listingTitle: checkoutOrders.listingTitle,
        totalWon: checkoutOrders.totalWon, userEmail: checkoutOrders.userEmail,
      })
      .from(checkoutOrders).where(eq(checkoutOrders.id, id)).limit(1);
    if (o) {
      await notifyOrderEvent('paid_manual', {
        invoiceNo: o.invoiceNo, listingTitle: o.listingTitle,
        totalWon: o.totalWon, userEmail: o.userEmail,
      }).catch(() => false);
    }
    // AI 여행 견적 인보이스면 일정을 '스케줄 완성'으로 올리고 고객에게 안내 메일
    await onTripOrderPaid(id).catch(() => undefined);
    await onRegistryAgencyPaid(id).catch(() => undefined);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'update_failed';
    if (msg.includes('NEXT_REDIRECT')) throw err;
    back(formData, `?error=${encodeURIComponent(msg)}`);
  }
  revalidatePath('/master/orders');
  back(formData);
}

/**
 * 병원 실결제액 확정 — 의료상품 주문의 수수료 정산 기준 입력.
 *
 * 플랫폼 결제액이 아니라 환자가 병원에서 실제로 결제한 금액이
 * 수수료 기준이다. 이 액션이 원장을 만든다 (재입력 = 정정 재정산).
 */
export async function settleHospitalActualAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const actualAmountWon = Math.round(Number(formData.get('actualAmountWon') ?? 0));
  const procedureYmd = String(formData.get('procedureYmd') ?? '') || null;
  const feePctRaw = String(formData.get('feePct') ?? '').trim();
  const feePct = feePctRaw ? Number(feePctRaw) : null;
  if (!id) back(formData, '?error=missing_id');
  if (feePct !== null && !(feePct > 0 && feePct <= 100)) back(formData, `?error=${encodeURIComponent('병원 수수료율은 0보다 크고 100 이하인 숫자여야 합니다')}`);
  if (!Number.isFinite(actualAmountWon) || actualAmountWon <= 0) {
    back(formData, `?error=${encodeURIComponent('실결제액을 입력해 주세요')}`);
  }
  try {
    await settleOrderHospitalFeeActual({ orderId: id, actualAmountWon, procedureYmd, hospitalFeeBp: feePct === null ? null : Math.round(feePct * 100) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'settle_failed';
    if (msg.includes('NEXT_REDIRECT')) throw err;
    back(formData, `?error=${encodeURIComponent(msg)}`);
  }
  revalidatePath('/master/orders');
  back(formData);
}

/**
 * 예약 확정 — 예약금 입금이 확인된 주문에 대해, 운영자가 해당
 * 날짜·시간 예약 가능 여부를 파트너와 확인한 뒤 누른다. 불가하면
 * 이 버튼 대신 고객 연락처로 일정을 조율하고 날짜 변경 후 확정한다.
 */
export async function confirmReservationAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  if (!id) back(formData, '?error=missing_id');
  try {
    const [order] = await db
      .select({ id: checkoutOrders.id, status: checkoutOrders.status, meta: checkoutOrders.meta, userId: checkoutOrders.userId, invoiceNo: checkoutOrders.invoiceNo, listingTitle: checkoutOrders.listingTitle, reserveDate: checkoutOrders.reserveDate, reserveTime: checkoutOrders.reserveTime, locale: checkoutOrders.locale })
      .from(checkoutOrders)
      .where(eq(checkoutOrders.id, id))
      .limit(1);
    if (!order) back(formData, '?error=not_found');
    if (order.status !== 'paid') {
      back(formData, `?error=${encodeURIComponent('예약금 입금 확인(paid) 후 확정할 수 있습니다')}`);
    }
    await db
      .update(checkoutOrders)
      .set({
        meta: { ...(order.meta ?? {}), reserveConfirmedAt: new Date().toISOString() },
        updatedAt: new Date(),
      })
      .where(eq(checkoutOrders.id, order.id));
    // 회원이면 앱 푸시 '예약이 확정되었어요' — 누르면 마이페이지의 그 예약으로
    await sendPushToUser(order.userId, {
      category: 'booking', fallbackLocale: order.locale, collapseId: `confirmed:${order.invoiceNo}`, data: { invoiceNo: order.invoiceNo },
      content: (locale, t) => ({
        title: t.confirmedTitle,
        body: fill(t.confirmedBody, { title: order.listingTitle, date: `${order.reserveDate ?? ''} ${order.reserveTime && order.reserveTime !== '-' ? order.reserveTime : ''}`.trim() }),
        url: `/${locale}/me?invoice=${encodeURIComponent(order.invoiceNo)}`,
      }),
    }).catch(() => 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'confirm_failed';
    if (msg.includes('NEXT_REDIRECT')) throw err;
    back(formData, `?error=${encodeURIComponent(msg)}`);
  }
  revalidatePath('/master/orders');
  back(formData);
}

export async function cancelOrderAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  if (!id) back(formData, '?error=missing_id');
  try {
    // 적립된 마진이 있으면 함께 환수하고 주문을 취소한다.
    // reverseOrder 는 원장 환수 + 주문 상태를 cancelled 로 바꾼다.
    await reverseOrder(id, '주문 취소');
    // 마진 행이 없던 주문(귀속 없음 등)도 확실히 취소 처리
    await db
      .update(checkoutOrders)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(checkoutOrders.id, id));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'update_failed';
    if (msg.includes('NEXT_REDIRECT')) throw err;
    back(formData, `?error=${encodeURIComponent(msg)}`);
  }
  revalidatePath('/master/orders');
  back(formData);
}

/** 병원 진료 예약 요청(hospital_visit) 확정 — 결제 없이 status paid + reserveConfirmedAt. 병원과 맞춘 날짜·시간으로 바꿔 확정할 수 있다. */
export async function confirmHospitalVisitAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const visitYmd = String(formData.get('visitYmd') ?? '').trim();
  const visitTime = String(formData.get('visitTime') ?? '').trim();
  if (!id) back(formData, '?error=missing_id');
  if (visitYmd && !/^\d{4}-\d{2}-\d{2}$/.test(visitYmd)) back(formData, `?error=${encodeURIComponent('날짜 형식이 올바르지 않습니다')}`);
  const r = await confirmHospitalVisit(id, { visitYmd: visitYmd || undefined, visitTime: visitTime || undefined });
  if (!r.ok) back(formData, `?error=${encodeURIComponent(r.reason)}`);
  revalidatePath('/master/orders');
  back(formData, `?ok=${encodeURIComponent(`${r.invoiceNo} 진료 예약 확정 — 환자 마이페이지에 QR 예약증 생성${r.emailed ? ' · 이메일 발송' : ''}`)}`);
}

/**
 * 견적 인보이스 발행 — 가격을 미리 안 보여주는 상품(호텔 등). 문의에 답하며 금액이 정해지면
 * 회원 이메일 앞으로 토스 인보이스를 만들고 회원 언어로 메일을 보낸다. 회원은 마이페이지에서 결제.
 */
export async function issueQuoteInvoiceAction(formData: FormData): Promise<void> {
  await assertMaster();
  const email = String(formData.get('email') ?? '').trim();
  const localeRaw = String(formData.get('locale') ?? 'kr');
  const locale = (PUBLIC_LOCALES as readonly string[]).includes(localeRaw) ? (localeRaw as PublicLocale) : 'kr';
  const title = String(formData.get('title') ?? '').trim();
  const amountWon = Math.round(Number(String(formData.get('amountWon') ?? '').replace(/[^\d]/g, '')));
  const note = String(formData.get('note') ?? '').trim() || null;
  const dateRaw = String(formData.get('dateYmd') ?? '').trim();
  const dateYmd = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null;
  const periodLabel = String(formData.get('periodLabel') ?? '').trim() || null;
  const guests = Math.max(1, Math.round(Number(String(formData.get('guests') ?? '1')) || 1));
  const listingSlug = String(formData.get('listingSlug') ?? '').trim() || null;
  const interestKey = String(formData.get('interestKey') ?? 'hotel').trim() || 'hotel';
  const r = await issueQuoteInvoice({ email, locale, title, amountWon, note, dateYmd, periodLabel, guests, listingSlug, interestKey });
  if (!r.ok) back(formData, `?error=${encodeURIComponent(r.error)}`);
  revalidatePath('/master/orders');
  back(formData, `?ok=${encodeURIComponent(`견적 인보이스 발행 · ${r.invoiceNo}${r.emailSent ? ' · 이메일 발송됨' : ' · 이메일 발송 실패(회원에게 직접 안내)'}`)}`);
}

/** 호텔 예약 문의 행에 금액을 넣어 그 자리에서 견적 인보이스(토스)로 바꾼다 — 회원 메일 + 메신저용 결제 링크. */
export async function issueQuoteFromRequestAction(formData: FormData): Promise<void> {
  await assertMaster();
  const id = String(formData.get('id') ?? '');
  const amountWon = Math.round(Number(String(formData.get('amountWon') ?? '').replace(/[^\d]/g, '')));
  const note = String(formData.get('note') ?? '').trim() || null;
  const localeRaw = String(formData.get('locale') ?? 'kr');
  const locale = (PUBLIC_LOCALES as readonly string[]).includes(localeRaw) ? (localeRaw as PublicLocale) : 'kr';
  if (!id) back(formData, '?error=missing_id');
  const r = await convertStayRequestToQuote(id, { amountWon, note, locale });
  if (!r.ok) back(formData, `?error=${encodeURIComponent(r.error)}`);
  revalidatePath('/master/orders');
  back(formData, `?ok=${encodeURIComponent(`견적 발행 · ${r.invoiceNo} · ${r.member ? (r.emailSent ? '회원 메일 발송됨' : '회원 (메일 발송 실패 — 직접 안내)') : (r.emailSent ? '비회원 메일 발송됨' : '비회원')} · 메신저용 결제 링크: ${r.payLink}`)}`);
}

