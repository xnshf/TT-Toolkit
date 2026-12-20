function recordKey({ sessionId, event }) {
    return `${sessionId}:${event.sequence}`;
}

// 跟踪用户已经看到的最新日志；未跟随且离开最新页时累计新增匹配条数。
export function createLatestTracker() {
    let seenKey = null;
    let unseen = 0;
    return {
        get unseen() { return unseen; },
        reset() {
            seenKey = null;
            unseen = 0;
        },
        clearUnseen() {
            unseen = 0;
        },
        update(results, { followLatest, loading }) {
            const newestKey = results.length ? recordKey(results.at(-1)) : null;
            if (!newestKey)
                return;
            if (!seenKey || loading) {
                seenKey = newestKey;
                unseen = 0;
                return;
            }
            if (newestKey === seenKey)
                return;
            const index = results.findIndex(record => recordKey(record) === seenKey);
            if (index < 0) {
                seenKey = newestKey;
                unseen = 0;
                return;
            }
            if (followLatest) {
                seenKey = newestKey;
                unseen = 0;
                return;
            }
            unseen = results.length - 1 - index;
        },
    };
}
