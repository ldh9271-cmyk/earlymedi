/**
 * 운영자 텔레그램 알림.
 *
 * 결제·주문·문의 이벤트를 운영자 텔레그램으로 보낸다. 인박스용
 * 조직별 텔레그램 채널(lib/channels/telegram-adapter)과는 별개로,
 * 환경 변수만으로 동작하는 전역 알림이다:
 *
 *   TELEGRAM_BOT_TOKEN      @BotFather 로 만든 봇 토큰
 *   TELEGRAM_ADMIN_GROUP_ID 알림 받을 그룹 chat id (음수, 쉼표로 복수). 있으면 그룹으로 보낸다.
 *   TELEGRAM_ADMIN_CHAT_ID  개인 chat id (쉼표로 복수). 그룹이 없거나 그룹 발송이 실패했을 때 받는다.
 *
 * 미설정이면 조용히 아무것도 하지 않는다 — 알림 실패가 결제 흐름을
 * 막아서는 안 되므로 호출부는 항상 .catch(() => {}) 로 감싼다.
 *
 * 'server-only' 가드는 두지 않는다 — referral service 경유로 통합
 * 테스트(node)에서도 로드된다. 토큰은 NEXT_PUBLIC 이 아니라 클라이언트
 * 번들에 노출되지 않고, vitest 실행 중에는 발송 자체를 차단한다.
 */

const API = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 8000;

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function won(n: number): string {
  return `₩${n.toLocaleString('ko-KR')}`;
}

function idList(v: string | undefined): string[] {
  return (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * 한 대화로 발송. 일반 그룹이 슈퍼그룹으로 바뀌면 chat id 도 바뀌는데, 텔레그램이 오류와 함께 새 id 를
 * 알려 주므로 그 id 로 한 번 더 보낸다 (안 그러면 그때부터 알림이 조용히 끊긴다).
 */
async function postTelegram(token: string, chatId: string, html: string, fetchFn: typeof fetch): Promise<boolean> {
  let target = chatId;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchFn(`${API}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.ok) return true;
      const err = (await res.json().catch(() => null)) as { description?: string; parameters?: { migrate_to_chat_id?: number } } | null;
      const moved = err?.parameters?.migrate_to_chat_id;
      console.warn(`[telegram] 발송 실패 ${res.status} ${err?.description ?? ''}${moved ? ` — 새 그룹 id ${moved}, 환경 변수를 바꿔 주세요` : ''}`);
      if (!moved) return false;
      target = String(moved);
    } catch (e) {
      // 요청 주소에 토큰이 들어 있어 오류 본문은 남기지 않는다
      console.warn(`[telegram] 발송 실패 ${e instanceof Error ? e.name : 'unknown'}`);
      return false;
    }
  }
  return false;
}

/** 그룹 우선 발송. 그룹이 하나도 받지 못하면 개인 대화로 보내 알림이 사라지지 않게 한다. */
export async function deliverAdminTelegram(
  html: string,
  to: { token: string; groupIds: string[]; personalIds: string[] },
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const sendAll = async (ids: string[], text: string): Promise<boolean> => {
    let anyOk = false;
    for (const id of ids) anyOk = (await postTelegram(to.token, id, text, fetchFn)) || anyOk;
    return anyOk;
  };
  if (to.groupIds.length === 0) return sendAll(to.personalIds, html);
  if (await sendAll(to.groupIds, html)) return true;
  return sendAll(to.personalIds, `⚠️ 그룹 발송 실패 — 개인 대화로 보냅니다\n${html}`);
}

/** HTML 모드 운영자 텔레그램 발송. */
export async function sendAdminTelegram(html: string): Promise<boolean> {
  if (process.env.VITEST) return false; // 통합 테스트가 실데이터로 돌 때 오발송 방지
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return false;
  return deliverAdminTelegram(html, {
    token,
    groupIds: idList(process.env.TELEGRAM_ADMIN_GROUP_ID),
    personalIds: idList(process.env.TELEGRAM_ADMIN_CHAT_ID),
  });
}

/** 공개 포털 1:1 문의 접수 알림 — 문의 DB에 저장되는 정보 그대로 전달. */
export async function notifyInquiryEvent(q: {
  locale: string;
  name: string;
  countryCode: string;
  contact: string;
  birthDate?: string | null;
  interests?: string[];
  hospitalName?: string | null;
  memo?: string;
  /** 예약 요청 등 추가 줄 (성별·전화·메신저·희망 일시·인보이스) */
  extra?: string[];
}): Promise<boolean> {
  const lines = [
    `<b>📩 새 1:1 문의</b> (${esc(q.locale.toUpperCase())})`,
    `이름: ${esc(q.name)} (${esc(q.countryCode)})`,
    `연락처: ${esc(q.contact)}`,
  ];
  if (q.birthDate) lines.push(`생년월일: ${esc(q.birthDate)}`);
  if (q.interests && q.interests.length > 0) lines.push(`관심 분야: ${esc(q.interests.join(', '))}`);
  if (q.hospitalName) lines.push(`관심 병원: ${esc(q.hospitalName)}`);
  if (q.extra?.length) lines.push(...q.extra.map((l) => esc(l)));
  if (q.memo?.trim()) lines.push('', esc(q.memo.trim().slice(0, 800)));
  lines.push('', 'https://www.glowuptour.com/agency/inbox');
  return sendAdminTelegram(lines.join('\n'));
}

/** 신규 회원 가입 알림 — OAuth·이메일 인증 콜백에서 1회. */
export async function notifySignupEvent(q: {
  email: string;
  name?: string | null;
  kind: 'general' | 'biz';
  refLabel?: string | null;
}): Promise<boolean> {
  const lines = [
    `<b>🙋 새 회원 가입</b> (${q.kind === 'biz' ? 'BIZ · 파트너 센터' : '일반 · 공개 포털'})`,
    esc(q.email),
  ];
  if (q.name) lines.push(`이름: ${esc(q.name)}`);
  if (q.refLabel) lines.push(`파트너·추천 경유: ${esc(q.refLabel)}`);
  lines.push('', 'https://www.glowuptour.com/master/members');
  return sendAdminTelegram(lines.join('\n'));
}

/** 리드 마켓 열람(DB 판매) 알림 — 병원이 국내 문의를 건당 구매한 시점. */
export async function notifyLeadUnlockEvent(q: {
  orgName: string;
  priceWon: number;
  interestKey: string;
  balanceKrw: number;
}): Promise<boolean> {
  const lines = [
    '<b>🔓 리드 DB 판매</b>',
    `병원: ${esc(q.orgName)}`,
    `열람가: ${won(q.priceWon)} (${esc(q.interestKey)}) · 남은 잔액: ${won(q.balanceKrw)}`,
    '',
    'https://www.glowuptour.com/master/lead-topups',
  ];
  return sendAdminTelegram(lines.join('\n'));
}

/** 파트너 실적 알림 — 수당 원장 생성(마진 적립·수수료 정산·실적 등록) 시. */
export async function notifyDistributorAccrual(q: {
  kind: '여행 마진 적립' | '병원 수수료 정산' | '실적 등록';
  distributorLabel: string;
  invoiceNo: string;
  baseWon: number;
  amountWon: number;
}): Promise<boolean> {
  const lines = [
    `<b>📈 파트너 실적 — ${q.kind}</b>`,
    `파트너: ${esc(q.distributorLabel)}`,
    `<code>${esc(q.invoiceNo)}</code> · 기준액 ${won(q.baseWon)} → 수당 ${won(q.amountWon)}`,
    '',
    'https://www.glowuptour.com/master/partners',
  ];
  return sendAdminTelegram(lines.join('\n'));
}

/** 파트너·추천 코드로 회원이 새로 귀속된 시점 (최초 1회). */
export async function notifyAttributionEvent(q: {
  partnerLabel: string;
  source: string;
}): Promise<boolean> {
  return sendAdminTelegram(
    [`<b>👥 파트너 회원 귀속</b>`, `코드: ${esc(q.partnerLabel)} · 경로: ${esc(q.source)}`].join('\n'),
  );
}

const EVENT_HEAD: Record<string, string> = {
  issued: '🧾 새 예약 인보이스',
  reported: '💰 입금 신고 — 확인 필요',
  paid: '✅ 결제 확정',
  paid_manual: '✅ 입금 확인 (관리자 처리)',
};

/** 주문 이벤트 공용 포맷 — 호출부는 알고 있는 필드만 넘기면 된다. */
export async function notifyOrderEvent(
  kind: 'issued' | 'reported' | 'paid' | 'paid_manual',
  o: {
    invoiceNo: string;
    listingTitle?: string | null;
    totalWon?: number | null;
    guests?: number | null;
    reserveDate?: string | null;
    reserveTime?: string | null;
    userEmail?: string | null;
    locale?: string | null;
    method?: string | null;
    /** 전화·메신저·국가 등 연락 수단 요약 한 줄. */
    contact?: string | null;
    /** 부가 안내 한 줄 (현장결제 예정액, 확정 필요 등). */
    extra?: string | null;
  },
): Promise<boolean> {
  const lines = [
    `<b>${EVENT_HEAD[kind] ?? kind}</b>`,
    `<code>${esc(o.invoiceNo)}</code>${o.listingTitle ? ` · ${esc(o.listingTitle)}` : ''}`,
  ];
  if (o.reserveDate) {
    lines.push(`${esc(o.reserveDate)}${o.reserveTime ? ` ${esc(o.reserveTime)}` : ''}${o.guests ? ` · ${o.guests}명` : ''}`);
  }
  if (typeof o.totalWon === 'number') {
    lines.push(`${won(o.totalWon)}${o.method ? ` · ${esc(o.method)}` : ''}${o.locale ? ` · ${esc(o.locale)}` : ''}`);
  }
  if (o.userEmail) lines.push(`회원: ${esc(o.userEmail)}`);
  if (o.contact) lines.push(`연락처: ${esc(o.contact)}`);
  if (o.extra) lines.push(esc(o.extra));
  lines.push(`https://www.glowuptour.com/master/orders/${encodeURIComponent(o.invoiceNo)}`);
  return sendAdminTelegram(lines.join('\n'));
}

/**
 * 사업자(파트너 센터) 조직 가입 알림 — /signup 의 quickSignupAction·provisionOrganizationAction 이 조직·소유자 멤버십을
 * 만든 직후 1회. (notifySignupEvent 는 OAuth 콜백에서만 울려 이메일 가입 사업자는 알림이 없었음 — 2026-11-11 Early 지적)
 * 마스터가 승인·병원 연결을 할 수 있는 화면 링크를 함께 보낸다.
 */
export async function notifyBusinessSignupEvent(q: {
  orgId: string;
  orgName: string;
  accountType: string;
  partnerSubtype?: string | null;
  representativeName?: string | null;
  email?: string | null;
  phone?: string | null;
  claimed?: string | null;
}): Promise<boolean> {
  const typeKo: Record<string, string> = { medical: '의료기관', non_medical: '파트너(뷰티·숙박·식당·여행)', agency: '유치업체(에이전시)', freelancer: '프리랜서 추천인' };
  const lines = [
    `<b>🏢 사업자 가입</b> ${esc(typeKo[q.accountType] ?? q.accountType)}${q.partnerSubtype ? ` · ${esc(q.partnerSubtype)}` : ''}`,
    `조직: ${esc(q.orgName)}`,
    `${q.representativeName ? `대표: ${esc(q.representativeName)} · ` : ''}${esc(q.email ?? '(이메일 없음)')}${q.phone ? ` · ${esc(q.phone)}` : ''}`,
  ];
  if (q.claimed) lines.push(`레지스트리 연결 요청: ${esc(q.claimed)}`);
  lines.push('', `승인·병원 연결: https://www.glowuptour.com/master/orgs/${q.orgId}`, 'https://www.glowuptour.com/master/members?tab=biz');
  return sendAdminTelegram(lines.join('\n'));
}
