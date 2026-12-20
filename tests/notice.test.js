import { describe, expect, it, vi } from 'vitest';
import { createNoticeController, noticeBanner } from '../src/ui/notice.js';

function fakeTimer() {
    let nextId = 1;
    const callbacks = new Map();
    return {
        setTimeout: vi.fn(fn => {
            const id = nextId++;
            callbacks.set(id, fn);
            return id;
        }),
        clearTimeout: vi.fn(id => {
            callbacks.delete(id);
        }),
        expire: id => {
            const target = id === undefined ? [...callbacks.keys()].at(-1) : id;
            const callback = callbacks.get(target);
            callbacks.delete(target);
            callback?.();
        },
        pendingIds: () => [...callbacks.keys()],
    };
}

describe('notice lifecycle', () => {
    it('automatically removes success feedback and requests a render', () => {
        const timer = fakeTimer();
        const render = vi.fn();
        const notices = createNoticeController(render, timer);
        notices.show('已保存', 'success');
        expect(notices.current).toEqual({ text: '已保存', kind: 'success' });
        timer.expire();
        expect(notices.current).toBeNull();
        expect(render).toHaveBeenCalledOnce();
    });

    it('keeps actionable errors visible until dismissed', () => {
        const timer = fakeTimer();
        const render = vi.fn();
        const notices = createNoticeController(render, timer);
        notices.show('保存失败', 'danger');
        expect(timer.setTimeout).not.toHaveBeenCalled();
        const banner = noticeBanner(notices.current, () => notices.clear(true));
        expect(banner.getAttribute('role')).toBe('alert');
        expect(banner.textContent).toContain('保存失败');
        banner.querySelector('button').click();
        expect(notices.current).toBeNull();
        expect(render).toHaveBeenCalledOnce();
    });

    it('cancels the earlier timer when consecutive shows replace the notice', () => {
        const timer = fakeTimer();
        const render = vi.fn();
        const notices = createNoticeController(render, timer);
        notices.show('第一条', 'success');
        const firstId = timer.setTimeout.mock.results[0].value;
        notices.show('第二条', 'success');
        const secondId = timer.setTimeout.mock.results[1].value;
        expect(timer.clearTimeout).toHaveBeenCalledWith(firstId);
        expect(timer.pendingIds()).toEqual([secondId]);
        timer.expire(firstId);
        expect(notices.current).toEqual({ text: '第二条', kind: 'success' });
        expect(render).not.toHaveBeenCalled();
        timer.expire(secondId);
        expect(notices.current).toBeNull();
        expect(render).toHaveBeenCalledOnce();
    });

    it('cancels the pending timer on clear and dispose', () => {
        const timer = fakeTimer();
        const render = vi.fn();
        const notices = createNoticeController(render, timer);
        notices.show('已保存', 'success');
        const clearedId = timer.setTimeout.mock.results[0].value;
        notices.clear();
        expect(timer.clearTimeout).toHaveBeenCalledWith(clearedId);
        expect(timer.pendingIds()).toEqual([]);
        timer.expire(clearedId);
        expect(render).not.toHaveBeenCalled();

        notices.show('又保存', 'success');
        const disposedId = timer.setTimeout.mock.results[1].value;
        notices.dispose();
        expect(timer.clearTimeout).toHaveBeenCalledWith(disposedId);
        expect(timer.pendingIds()).toEqual([]);
        timer.expire(disposedId);
        expect(render).not.toHaveBeenCalled();
    });
});
