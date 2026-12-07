import { describe, expect, it, vi } from 'vitest';
import { deliverAdminTelegram, sendAdminTelegram } from '@/lib/notify/admin-alert';

type Reply = { ok: boolean; status?: number; body?: unknown } | 'throw';

/** chat id 별 응답을 정해 두고, 실제로 보낸 chat id 순서를 기록한다. */
function fakeFetch(replies: Record<string, Reply>) {
  const sent: { chatId: string; text: string }[] = [];
  const fn = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { chat_id: string; text: string };
    sent.push({ chatId: body.chat_id, text: body.text });
    const r = replies[body.chat_id] ?? { ok: true };
    if (r === 'throw') throw new Error('network');
    return { ok: r.ok, status: r.status ?? (r.ok ? 200 : 400), json: async () => r.body ?? {} };
  });
  return { fn: fn as unknown as typeof fetch, sent };
}

const base = { token: 't', groupIds: ['-100'], personalIds: ['1', '2'] };

describe('운영자 텔레그램 발송', () => {
  it('그룹이 있으면 그룹에만 보낸다', async () => {
    const f = fakeFetch({});
    expect(await deliverAdminTelegram('hi', base, f.fn)).toBe(true);
    expect(f.sent.map((s) => s.chatId)).toEqual(['-100']);
  });

  it('그룹이 없으면 예전처럼 개인 모두에게 보낸다', async () => {
    const f = fakeFetch({ '1': { ok: false } });
    expect(await deliverAdminTelegram('hi', { ...base, groupIds: [] }, f.fn)).toBe(true);
    expect(f.sent.map((s) => s.chatId)).toEqual(['1', '2']);
  });

  it('그룹 발송이 실패하면 개인 대화로 알린다', async () => {
    for (const reply of [{ ok: false, status: 403 } as Reply, 'throw' as Reply]) {
      const f = fakeFetch({ '-100': reply });
      expect(await deliverAdminTelegram('hi', base, f.fn)).toBe(true);
      expect(f.sent.map((s) => s.chatId)).toEqual(['-100', '1', '2']);
      expect(f.sent[1]?.text).toContain('그룹 발송 실패');
    }
  });

  it('그룹이 슈퍼그룹으로 바뀌면 새 id 로 다시 보낸다', async () => {
    const f = fakeFetch({ '-100': { ok: false, body: { parameters: { migrate_to_chat_id: -1009 } } } });
    expect(await deliverAdminTelegram('hi', base, f.fn)).toBe(true);
    expect(f.sent.map((s) => s.chatId)).toEqual(['-100', '-1009']);
  });

  it('테스트 실행 중에는 실제로 보내지 않는다', async () => {
    expect(await sendAdminTelegram('hi')).toBe(false);
  });
});
