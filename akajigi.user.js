// ==UserScript==
// @name         아카지기 - 아카라이브 차단 관리 도우미
// @namespace    https://arca.live/
// @version      1.3.1
// @description  여러 채널 중 선택한 차단 목록을 직접 열어 모아 보고, 채문게 작성자의 차단 정보를 자동으로 조회해 해제·감경합니다.
// @homepageURL  https://github.com/aemi8005-lang/anime-community-friend
// @updateURL    https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/akajigi.user.js
// @downloadURL  https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/akajigi.user.js
// @match        https://arca.live/b/*/blocked*
// @match        https://arca.live/b/whyiblocked
// @match        https://arca.live/b/whyiblocked/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        window.close
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function arcaBlockHistory() {
    'use strict';

    // id는 URL의 채널 ID, name은 화면에 보여줄 이름입니다.
    // 여러 채널 예: [{ id: 'projectmugen', name: '무한대 ANANTA' }, { id: 'genshin', name: '원신' }]
    // 이름이 필요 없는 채널은 'genshin'처럼 ID 문자열만 적어도 됩니다.
    // 2개 이상 등록하면 ON/OFF 아래에 조회 채널 선택기가 나타납니다.
    const TARGET_CHANNELS = [{ id: 'projectmugen', name: '무한대 ANANTA' }, { id: 'genshin', name: '원신' }];

    // 아카라이브가 차단 목록(/blocked)에 대한 스크립트 요청(fetch)을 403으로 거절합니다.
    // 그래서 이 스크립트는 실제로 연 차단 목록 화면만 읽습니다.
    // 채문게 조회가 ON이면 백그라운드 탭 하나가 목록을 한 페이지씩 넘기고, 끝나면 닫힙니다.

    const isAppealRoute = /^\/b\/whyiblocked(?:\/|$)/.test(location.pathname);
    const isAppeal = /^\/b\/whyiblocked\/\d+\/?$/.test(location.pathname);
    const CHANNEL_SELECTION_KEY = 'arca-block-history:appeal-channel:v1';
    const channelNames = new Map();
    for (const entry of Array.isArray(TARGET_CHANNELS) ? TARGET_CHANNELS : []) {
        const id = (typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '').trim();
        if (!/^[a-zA-Z0-9_-]+$/.test(id) || channelNames.has(id)) continue;
        const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
        channelNames.set(id, name || id);
    }
    const configuredChannels = [...channelNames.keys()];
    const displayChannel = (id) => channelNames.get(id) || id;

    function selectedChannel() {
        if (configuredChannels.length < 2) return configuredChannels[0] || '';
        try {
            const local = window.localStorage.getItem(CHANNEL_SELECTION_KEY);
            if (configuredChannels.includes(local)) return local;
        } catch (_) { /* 스크립트 저장소도 확인 */ }
        try {
            if (typeof GM_getValue === 'function') {
                const saved = GM_getValue(CHANNEL_SELECTION_KEY, '');
                if (configuredChannels.includes(saved)) return saved;
            }
        } catch (_) { /* 첫 번째 등록 채널 사용 */ }
        return configuredChannels[0] || '';
    }

    const channel = isAppealRoute ? selectedChannel() : (location.pathname.match(/^\/b\/([^/]+)\/blocked\/?$/) || [])[1];
    if (!channel || document.getElementById('abh-root') || document.getElementById('abh-appeal') || document.getElementById('abh-toggle')) return;
    const channelLabel = displayChannel(channel);
    const channelConfirmation = channelLabel === channel ? channel : `${channelLabel} (${channel})`;

    const BASE_PATH = `/b/${channel}/blocked`;
    const PAGE_DELAY = 1000;                    // 자동 조회에서 다음 페이지로 넘어가기 전 대기 시간
    const PAGE_TIMEOUT = 60 * 1000;             // 한 페이지의 응답을 기다리는 최대 시간
    const LOOKUP_TTL = 10 * 60 * 1000;          // 작성자 조회 결과(해제 링크 포함) 보관 시간
    const COLLECTION_TTL = 24 * 60 * 60 * 1000; // 모아 본 차단 내역 보관 시간
    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
    const cleanText = (node) => (node?.textContent || '').replace(/\s+/g, ' ').trim();
    const normalizeSearch = (text) => String(text).normalize('NFKC').toLocaleLowerCase('ko-KR');
    const koreanTime = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const state = {
        rows: [], pages: 0, scanned: 0, skipped: 0, query: '', moderator: '', sort: 'start-desc',
        running: false, controller: null, status: '수집 시작을 누른 뒤 페이지를 넘기면 차단 내역이 쌓입니다.', complete: false, next: '',
        statusType: 'idle', updated: '', started: false, open: false,
    };

    function listUrl(value, base = location.origin) {
        try {
            const url = new URL(value, base);
            if (url.origin !== location.origin || url.pathname.replace(/\/$/, '') !== BASE_PATH) return '';
            url.hash = '';
            url.searchParams.sort();
            return url.href;
        } catch (_) { return ''; }
    }

    function profileUrl(value, base) {
        try {
            const url = new URL(value, base);
            return url.origin === location.origin && /^\/u\/@[^/]+(?:\/\d+)?\/?$/.test(url.pathname) ? url.href : '';
        } catch (_) { return ''; }
    }

    function contentUrl(value, base) {
        try {
            const url = new URL(value, base);
            if (url.origin !== location.origin) return '';
            // 조회 가능한 게시물·댓글·관리 기록 경로만 링크로 표시한다.
            return /^\/b\/[^/]+\/(?:\d+(?:\/(?:comment\/)?\d+)?|audit(?:\/\d+)?)\/?$/.test(url.pathname) ? url.href : '';
        } catch (_) { return ''; }
    }

    function dateValue(time) {
        const raw = time?.getAttribute('datetime');
        const timestamp = raw ? Date.parse(raw) : NaN;
        const text = cleanText(time);
        const match = text.match(/^(\d{4})[.\/-](\d{1,2})[.\/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
        if (match) {
            const [, year, month, day, hour, minute, second] = match;
            const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            const full = hour ? `${date} ${hour.padStart(2, '0')}:${minute}:${second || '00'}` : date;
            return { date, full, timestamp: Number.isFinite(timestamp) ? timestamp : Date.parse(`${date}T${hour?.padStart(2, '0') || '00'}:${minute || '00'}:${second || '00'}+09:00`) };
        }
        const value = raw ? new Date(raw) : null;
        if (!value || Number.isNaN(value.getTime())) return { date: '', full: '' };
        const full = koreanTime.format(value).replace(',', '');
        return { date: full.slice(0, 10), full, timestamp };
    }

    function itemDates(item) {
        const full = $$('.dateinfo time.fulldatetime', item);
        if (full.length >= 2) return [dateValue(full[0]), dateValue(full[1])];
        const groups = $$('.dateinfo .extendableDatetime', item);
        if (groups.length >= 2) return groups.slice(0, 2).map((group) => dateValue($('time.fulldatetime, time[datetime], time', group)));
        const unique = new Map();
        for (const time of $$('.dateinfo time', item)) {
            const value = dateValue(time);
            if (value.date) unique.set(time.getAttribute('datetime') || value.full, value);
        }
        return Array.from(unique.values()).slice(0, 2);
    }

    function parseItem(item, sourceUrl) {
        const target = $('.target .user-info a[href], .target a[href]', item) || $('.target .user-info, .target', item);
        if (!target) return { invalid: true };
        const [start = { date: '', full: '' }, end = { date: '', full: '' }] = itemDates(item);
        const periodText = cleanText($('.dateinfo', item));
        const indefinite = !end.date && /영구|무기한|기한\s*없|permanent|indefinite/i.test(periodText);

        const name = (cleanText(target) || target.getAttribute('data-filter') || '').replace(/^@/, '');
        if (!name) return { invalid: true };
        const targetUrl = profileUrl(target.getAttribute('href'), sourceUrl);
        const reasonNode = $('main, .reason', item);
        const reason = cleanText(reasonNode) || '사유 없음';
        const links = [];
        for (const anchor of $$('a[href]', reasonNode || document.createElement('div'))) {
            const url = contentUrl(anchor.getAttribute('href'), sourceUrl);
            if (!url || links.some((link) => link.url === url)) continue;
            const parsed = new URL(url);
            const commentId = (parsed.hash.match(/^#c_(\d+)$/) || [])[1] || '';
            const auditId = (parsed.hash.match(/^#audit-(\d+)$/) || [])[1] || '';
            const comment = !!commentId || /comment|reply/i.test(parsed.hash)
                || /^\/b\/[^/]+\/\d+\/(?:comment\/)?\d+\/?$/.test(parsed.pathname)
                || Array.from(parsed.searchParams.keys()).some((key) => /comment|reply/i.test(key));
            const kind = auditId || /\/audit(?:\/|$)/.test(parsed.pathname) ? '관리 기록' : comment ? '댓글' : '게시물';
            const id = auditId || commentId || (parsed.pathname.match(/\/(\d+)\/?$/) || [])[1] || '';
            links.push({ url, label: `${kind}${id ? ` #${id}` : ''}` });
        }
        const moderatorNode = $('footer .user-info a[href], footer a[data-filter]', item);
        const moderator = (cleanText(moderatorNode) || moderatorNode?.getAttribute('data-filter') || '').replace(/^@/, '');
        const moderatorUrl = moderatorNode ? profileUrl(moderatorNode.getAttribute('href'), sourceUrl) : '';
        const moderatorKey = moderatorUrl || moderator;
        const blockId = (item.id.match(/^blocked-(\d+)$/) || [])[1] || '';
        const releaseLink = $$('footer a[href]', item).map((anchor) => {
            try {
                const url = new URL(anchor.getAttribute('href'), sourceUrl);
                return url.origin === location.origin && url.pathname === `/b/${channel}/unblock/${blockId}` ? url.href : '';
            } catch (_) { return ''; }
        }).find(Boolean) || '';
        const key = blockId || JSON.stringify([targetUrl, name, start.full, end.full, reason, links, moderatorKey]);
        const row = {
            key, blockId, sourceUrl, unblockUrl: releaseLink, name, profileUrl: targetUrl, start: start.date, end: end.date,
            startFull: start.full, endFull: end.full, reason, links,
            startAt: Number.isFinite(start.timestamp) ? start.timestamp : null, endAt: Number.isFinite(end.timestamp) ? end.timestamp : null, indefinite,
            startLabel: (start.date && start.date === end.date ? start.full : start.date) || '시작일 정보 없음',
            endLabel: (end.date && start.date === end.date ? end.full : end.date) || (indefinite ? '무기한' : '종료일 정보 없음'),
            moderator, moderatorKey, moderatorUrl,
        };
        row.search = normalizeSearch([
            name, target.getAttribute('data-filter') || '', start.full, end.full, periodText, row.startLabel, row.endLabel, reason, moderator,
            ...links.map((link) => `${link.label} ${link.url}`),
        ].join(' '));
        return row;
    }

    function nextPageUrl(doc, currentUrl) {
        let repeatedNext = '';
        const anchors = $$('a[href]', doc);
        const explicit = anchors.filter((anchor) => {
            const label = [cleanText(anchor), anchor.getAttribute('aria-label'), anchor.getAttribute('title')].filter(Boolean).join(' ');
            return anchor.rel.split(/\s+/).includes('next') || /^(?:다음(?:\s*페이지)?|next(?:\s*page)?|[›»→>]+)(?:\s|$)/i.test(label)
                || !!$('.ion-chevron-right, .fa-chevron-right, .bi-chevron-right, .ion-arrow-right-b', anchor);
        });
        for (const anchor of explicit) {
            if (anchor.closest('.disabled, [aria-disabled="true"]')) continue;
            const url = listUrl(anchor.getAttribute('href'), currentUrl);
            if (url && url !== listUrl(currentUrl)) return url;
            if (url) repeatedNext = url;
        }
        const headNext = $('link[rel="next"][href]', doc);
        if (headNext) return listUrl(headNext.getAttribute('href'), currentUrl);
        // 숫자 페이지만 있는 목록도 현재 페이지 바로 다음 번호를 따라간다.
        for (const pager of $$('.pagination, nav[aria-label*="pagination" i], nav[aria-label*="페이지"]', doc)) {
            const active = $('.active, [aria-current="page"]', pager);
            const currentPage = Number(cleanText(active)) || Number(new URL(currentUrl).searchParams.get('page')) || 1;
            const next = $$('a[href]', pager).find((anchor) => /^\d+$/.test(cleanText(anchor)) && Number(cleanText(anchor)) === currentPage + 1);
            if (next) return listUrl(next.getAttribute('href'), currentUrl);
        }
        return repeatedNext;
    }

    function abortError() { return new DOMException('수집 중단', 'AbortError'); }

    function delay(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal.aborted) return reject(abortError());
            const onAbort = () => { clearTimeout(timer); reject(abortError()); };
            const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    function validateDocument(doc) {
        const title = doc.title || '';
        if (/just a moment|attention required|access denied|접근\s*(?:거부|제한)/i.test(title)
            || $('form[action*="/login"] input[type="password"], #challenge-form, #cf-challenge-running', doc)) {
            throw new Error('로그인·접근 권한 또는 보안 확인이 필요합니다. 원래 차단 목록을 확인해 주세요.');
        }
        if ($('.blocked-item', doc)) return;
        const text = cleanText(doc.body);
        const emptyMessage = /차단(?:된|한)?\s*(?:내역|목록|사용자|이용자|유저|멤버|항목)?(?:이|가|은|는)?\s*(?:존재하지\s*않|없|비어)|(?:내역|목록|사용자|이용자|유저)(?:이|가)?\s*없습니다|no\s+(?:blocked\s+users|blocks)/i.test(text);
        const listContainer = $('.blocked-list, .blocked-items, #blocked-list, [data-role="blocked-list"]', doc);
        if (!emptyMessage && !listContainer) throw new Error('차단 목록을 확인할 수 없는 응답입니다. 현재 페이지의 권한과 화면 구성을 확인해 주세요.');
    }

    // 페이지 연결(links: 주소 → 다음 주소)을 첫 페이지부터 따라가 끝까지 확인했는지 판단한다.
    function chainState(links) {
        const seen = new Set();
        let url = listUrl(BASE_PATH);
        while (url && Object.prototype.hasOwnProperty.call(links, url) && !seen.has(url)) {
            seen.add(url);
            if (!links[url]) return { complete: true, next: '' };
            url = links[url];
        }
        return { complete: false, next: seen.has(url) ? '' : url };
    }

    function readPageRows(doc = document, url = listUrl(location.href)) {
        validateDocument(doc);
        const rows = [];
        let skipped = 0;
        for (const item of $$('.blocked-item', doc)) {
            const row = parseItem(item, url);
            if (row?.invalid) { skipped++; continue; }
            if (row) rows.push(row);
        }
        return { rows, skipped, url, next: nextPageUrl(doc, url) };
    }

    function readStore(key, ttl) {
        const all = GM_getValue(key, {}) || {};
        const oldest = Date.now() - ttl;
        return Object.fromEntries(Object.entries(all).filter(([, value]) => value && value.at > oldest));
    }

    function writeStore(key, ttl, id, value) {
        const all = readStore(key, ttl);
        if (value) all[id] = value; else delete all[id];
        GM_setValue(key, all);
    }

    const COLLECTION_KEY = 'arca-block-history:collection:v2';
    const LOOKUP_KEY = 'arca-block-history:lookup:v2';
    const CANCEL_KEY = 'arca-block-history:lookup-cancel:v1';
    const PANEL_KEY = 'abh-panel-open';
    const readCollection = () => readStore(COLLECTION_KEY, COLLECTION_TTL)[channel] || null;
    const saveCollection = (value) => writeStore(COLLECTION_KEY, COLLECTION_TTL, channel, value);
    const readLookup = (id) => readStore(LOOKUP_KEY, LOOKUP_TTL)[id] || null;
    const saveLookup = (value) => writeStore(LOOKUP_KEY, LOOKUP_TTL, value.id, value);

    function showCollection(collection) {
        const chain = chainState(collection.links);
        state.rows = collection.rows;
        state.pages = Object.keys(collection.links).length;
        state.skipped = Object.values(collection.skipped).reduce((sum, count) => sum + count, 0);
        state.started = true;
        state.next = chain.next;
        state.complete = chain.complete;
        const time = new Date(collection.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Seoul' });
        const message = `${chain.complete ? '수집 완료' : '일부 수집'} · ${state.pages}페이지 · 차단 ${state.rows.length.toLocaleString()}건 · ${time} 기준`;
        setStatus(`${message}${state.skipped ? ` · 형식을 확인할 수 없는 ${state.skipped}건 제외` : ''}${chain.complete ? '' : ' · 다음 페이지를 눌러 이어서 수집하세요.'}`,
            state.skipped ? 'warning' : chain.complete ? 'done' : 'running');
        syncModerators();
        renderRows();
        syncControls();
    }

    // 지금 화면에 열린 차단 목록 한 페이지를 모아 둔 내역에 합친다.
    function collectCurrentPage(collection) {
        const page = readPageRows();
        const rows = new Map(collection.rows.map((row) => [row.key, row]));
        // 해제 링크에는 보안 토큰이 있으므로 오래 보관하는 목록에는 남기지 않는다.
        page.rows.forEach((row) => rows.set(row.key, { ...row, unblockUrl: '' }));
        const updated = {
            at: Date.now(), rows: [...rows.values()],
            links: { ...collection.links, [page.url]: page.next },
            skipped: { ...collection.skipped, [page.url]: page.skipped },
        };
        saveCollection(updated);
        showCollection(updated);
    }

    function moveCollection(url) {
        sessionStorage.setItem(PANEL_KEY, '1');
        location.href = url;
    }

    function collectStep() {
        try {
            const root = listUrl(BASE_PATH);
            if (state.started && !state.complete && state.next) { moveCollection(state.next); return; }
            const empty = { at: Date.now(), rows: [], links: {}, skipped: {} };
            state.moderator = '';
            if (listUrl(location.href) !== root || state.started) { saveCollection(empty); moveCollection(BASE_PATH); return; }
            collectCurrentPage(empty);
        } catch (error) { setStatus(error.message, 'warning'); }
    }

    function clearCollection() {
        saveCollection(null);
        Object.assign(state, { rows: [], pages: 0, skipped: 0, started: false, complete: false, next: '', moderator: '' });
        setStatus('모아 둔 내역을 지웠습니다.', 'idle');
        syncModerators(); renderRows(); syncControls();
    }

    function resumeCollection() {
        const collection = readCollection();
        if (collection) {
            try { collectCurrentPage(collection); }
            catch (error) { showCollection(collection); setStatus(`이 페이지를 읽지 못했습니다 · ${error.message}`, 'warning'); }
        }
        if (sessionStorage.getItem(PANEL_KEY)) { sessionStorage.removeItem(PANEL_KEY); setOpen(true); }
    }

    // 채문게에서 연 자동 조회 탭(auto): 작성자를 찾거나 목록이 끝날 때까지 스스로 다음 페이지로 넘어간다.
    // 채문게가 잠깐 띄운 작업 탭: 이 화면을 읽어 결과만 넘긴다. 조작과 창 닫기는 채문게 화면이 맡는다.
    function runLookupPage() {
        const id = (location.hash.match(/^#abh-lookup=([\w-]+)$/) || [])[1];
        const lookup = id && readLookup(id);
        if (!lookup || lookup.channel !== channel || lookup.status !== 'open') return;
        let page;
        try { page = readPageRows(); }
        catch (error) { saveLookup({ ...lookup, status: 'error', message: error.message }); return; }
        if (lookup.auto && lookupCancelled(id)) { window.close(); return; }
        const found = page.rows.filter((row) => sameUser(row.profileUrl, lookup.target));
        const links = { ...lookup.links, [page.url]: page.next };
        const chain = chainState(links);
        const skipped = lookup.skipped + page.skipped;
        const done = lookup.single || (chain.complete && !skipped);
        const search = lookupSearchUrls(document, page.url, lookup.target).find((url) => !Object.prototype.hasOwnProperty.call(links, url)) || '';
        const status = found.length ? 'matched' : done ? 'complete' : 'open';
        const following = chain.next || search;
        const stuck = lookup.auto && status === 'open' && !following;
        saveLookup({
            ...lookup, at: Date.now(), rows: found, links, skipped, pages: Object.keys(links).length,
            next: chain.next, search, status: stuck ? 'error' : status,
            ...(stuck ? { message: skipped ? `읽지 못한 항목 ${skipped}건이 있어 차단 여부를 확정할 수 없습니다.` : '다음 페이지를 찾지 못해 전체 확인을 끝내지 못했습니다.' } : {}),
        });
        if (!lookup.auto) return;
        if (status !== 'open' || stuck) {
            // 보통은 채문게 화면이 먼저 닫는다. 그 화면이 이미 닫혔을 때를 위한 정리.
            setTimeout(() => window.close(), 5000);
            return;
        }
        setTimeout(() => {
            if (lookupCancelled(id)) { window.close(); return; }
            location.href = `${following}#abh-lookup=${id}`;
        }, PAGE_DELAY);
    }

    function lookupCancelled(id) { return !!readStore(CANCEL_KEY, LOOKUP_TTL)[id]; }

    function visibleRows() {
        const terms = normalizeSearch(state.query.trim()).split(/\s+/).filter(Boolean);
        const rows = state.rows.filter((row) => (!state.moderator || row.moderatorKey === state.moderator)
            && terms.every((term) => row.search.includes(term)));
        return rows.sort((a, b) => {
            if (state.sort === 'name') return a.name.localeCompare(b.name, 'ko') || b.startFull.localeCompare(a.startFull);
            if (state.sort === 'end-asc') return a.endFull.localeCompare(b.endFull) || a.name.localeCompare(b.name, 'ko');
            const order = a.startFull.localeCompare(b.startFull) || a.name.localeCompare(b.name, 'ko');
            return state.sort === 'start-asc' ? order : -order;
        });
    }

    function renderRows() {
        const rows = visibleRows();
        $('#abh-body').innerHTML = rows.map((row) => `<tr>
            <td>${row.profileUrl ? `<a class="abh-person" href="${esc(row.profileUrl)}" target="_blank" rel="noopener noreferrer">${esc(row.name)}</a>` : `<span class="abh-person">${esc(row.name)}</span>`}</td>
            <td><div class="abh-date" title="${esc(row.startFull)}">${esc(row.startLabel)}</div><div class="abh-date abh-muted" title="${esc(row.endFull)}">~ ${esc(row.endLabel)}</div></td>
            <td class="abh-reason">${esc(row.reason)}</td>
            <td><div class="abh-links">${row.links.length ? row.links.map((link) => `<a href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.label)} <span aria-hidden="true">↗</span></a>`).join('') : '<span class="abh-muted">링크 없음</span>'}</div></td>
            <td>${row.moderatorUrl ? `<a class="abh-mod-badge" href="${esc(row.moderatorUrl)}" target="_blank" rel="noopener noreferrer">${esc(row.moderator)}</a>` : `<span class="abh-muted">${esc(row.moderator || '정보 없음')}</span>`}</td>
        </tr>`).join('') || `<tr><td colspan="5"><div class="abh-empty"><span class="abh-empty-icon" aria-hidden="true">⌕</span><strong>${state.running ? '차단 내역을 수집하고 있습니다' : state.rows.length ? '검색 결과가 없습니다' : state.started ? '수집된 차단 내역이 없습니다' : '차단 내역을 한곳에서 확인하세요'}</strong><span>${state.running ? '찾은 항목은 이곳에 표시됩니다.' : state.rows.length ? '검색어나 관리자 필터를 바꿔보세요.' : state.started ? '수집 상태를 확인하거나 다시 수집해 주세요.' : '수집 시작을 누르고 페이지를 넘기면 여기에 쌓입니다.'}</span></div></td></tr>`;
        $('#abh-total').textContent = state.rows.length.toLocaleString();
        $('#abh-visible').textContent = rows.length.toLocaleString();
        $('#abh-pages').textContent = state.pages.toLocaleString();
        $('#abh-result-count').textContent = `${rows.length.toLocaleString()}건 표시 / 전체 ${state.rows.length.toLocaleString()}건`;
        $('#abh-clear').hidden = !state.query;
        $('#abh-launch').textContent = state.running ? `수집 중 · ${state.rows.length}건` : '차단 내역 조회';
    }

    function syncModerators() {
        const moderators = new Map(state.rows.filter((row) => row.moderatorKey).map((row) => [row.moderatorKey, row.moderator]));
        const select = $('#abh-moderator');
        select.innerHTML = '<option value="">모든 관리자</option>' + Array.from(moderators, ([key, name]) => ({ key, name }))
            .sort((a, b) => a.name.localeCompare(b.name, 'ko'))
            .map(({ key, name }) => `<option value="${esc(key)}">${esc(name)}</option>`).join('');
        select.value = state.moderator;
    }

    function setStatus(text, type = state.statusType) {
        state.status = text;
        state.statusType = type;
        const status = $('#abh-status');
        status.textContent = text;
        status.dataset.type = type;
    }

    function syncControls() {
        $('#abh-collect').textContent = !state.started ? '수집 시작' : state.complete || !state.next ? '처음부터 다시 수집' : '다음 페이지 수집';
        $('#abh-stop').hidden = !state.started;
    }

    let previousFocus;
    let previousOverflow;
    function setOpen(open) {
        if (state.open === open) return;
        state.open = open;
        const root = $('#abh-root');
        root.hidden = !open;
        $('#abh-launch').setAttribute('aria-expanded', String(open));
        if (open) {
            previousFocus = document.activeElement;
            previousOverflow = document.body.style.overflow;
            document.body.style.overflow = 'hidden';
            $('#abh-close').focus();
        } else {
            document.body.style.overflow = previousOverflow;
            if (previousFocus?.isConnected) previousFocus.focus();
        }
    }

    function mount() {
        const style = document.createElement('style');
        style.id = 'abh-style';
        style.textContent = `
            #abh-root,#abh-launch{--abh-accent:#4f46e5;--abh-accent-hover:#4338ca;--abh-accent-soft:#eef2ff;--abh-accent-border:#c7d2fe;--abh-ink:#0f172a;--abh-muted:#64748b;--abh-line:#e2e8f0;--abh-surface:#ffffff;--abh-soft:#f8fafc;font-family:"Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,"Segoe UI","Malgun Gothic",sans-serif;font-size:13px;line-height:1.6;text-align:left;letter-spacing:-0.01em;color-scheme:light;-webkit-font-smoothing:antialiased}
            #abh-root *,#abh-root *::before,#abh-root *::after{box-sizing:border-box}
            #abh-root[hidden],#abh-root [hidden]{display:none!important}
            #abh-launch{position:fixed;right:24px;bottom:24px;z-index:2147483645;border:1px solid rgba(255,255,255,.14);border-radius:9999px;background:linear-gradient(135deg,#1e293b,#0f172a);color:#fff;padding:12px 22px;box-shadow:0 10px 25px -5px rgba(15,23,42,.35),0 4px 10px -2px rgba(15,23,42,.2);font-weight:600;cursor:pointer;transition:transform .15s ease,box-shadow .15s ease,background .15s ease}
            #abh-launch:hover{transform:translateY(-2px);box-shadow:0 16px 32px -6px rgba(15,23,42,.45)}
            #abh-launch:active{transform:translateY(0)}
            #abh-root{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.55);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);padding:24px;color:var(--abh-ink);isolation:isolate}
            #abh-root .abh-dialog{width:min(1220px,100%);height:min(860px,92dvh);display:flex;flex-direction:column;overflow:hidden;background:var(--abh-surface);border:1px solid var(--abh-line);border-radius:20px;box-shadow:0 25px 60px -15px rgba(15,23,42,.32)}
            #abh-root button,#abh-root input,#abh-root select{font:inherit;line-height:1.5;margin:0;text-transform:none;letter-spacing:inherit}
            #abh-root button,#abh-root select{cursor:pointer;transition:all .15s ease}
            #abh-root button:disabled{opacity:.5;cursor:not-allowed}
            #abh-root :focus-visible,#abh-launch:focus-visible{outline:2px solid var(--abh-accent);outline-offset:2px}
            #abh-root a{color:var(--abh-accent);text-decoration:none;overflow-wrap:anywhere;font-weight:500}
            #abh-root a:hover{text-decoration:underline}
            #abh-root .abh-head{padding:22px 28px 18px;display:flex;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid var(--abh-line);flex-shrink:0}
            #abh-root .abh-eyebrow{display:inline-block;color:var(--abh-accent);background:var(--abh-accent-soft);border:1px solid var(--abh-accent-border);padding:2px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.02em;margin-bottom:6px;overflow-wrap:anywhere}
            #abh-root h2{color:var(--abh-ink);font-size:22px;line-height:1.3;font-weight:750;margin:0;letter-spacing:-0.02em}
            #abh-root .abh-description{margin:5px 0 0;color:var(--abh-muted);font-size:13px}
            #abh-root .abh-close{border:1px solid var(--abh-line);background:var(--abh-soft);color:var(--abh-muted);border-radius:10px;min-width:34px;height:34px;font-size:20px;line-height:1;padding:0;display:inline-flex;align-items:center;justify-content:center}
            #abh-root .abh-close:hover{background:var(--abh-line);color:var(--abh-ink)}
            #abh-root .abh-overview{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;padding:18px 28px 0;flex-shrink:0}
            #abh-root .abh-stat{border:1px solid var(--abh-line);border-radius:14px;background:var(--abh-soft);padding:13px 18px;display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--abh-muted);font-weight:500}
            #abh-root .abh-stat strong{color:var(--abh-ink);font-size:23px;font-weight:750;line-height:1.2;font-variant-numeric:tabular-nums}
            #abh-root .abh-stat:first-child{background:var(--abh-accent-soft);border-color:var(--abh-accent-border);color:var(--abh-accent)}
            #abh-root .abh-stat:first-child strong{color:var(--abh-accent)}
            #abh-root .abh-toolbar{display:flex;align-items:center;gap:10px;padding:16px 28px 12px;flex-shrink:0}
            #abh-root .abh-search{position:relative;flex:1;min-width:120px}
            #abh-root .abh-search-icon{position:absolute;left:13px;top:50%;transform:translateY(-50%);color:var(--abh-muted);font-size:18px;line-height:1;pointer-events:none}
            #abh-root .abh-search input{display:block;width:100%;height:40px;border:1px solid var(--abh-line);border-radius:10px;padding:8px 36px;background:var(--abh-soft);color:var(--abh-ink);transition:border-color .15s,background .15s,box-shadow .15s}
            #abh-root .abh-search input:focus{background:var(--abh-surface);border-color:var(--abh-accent);box-shadow:0 0 0 3px var(--abh-accent-soft);outline:none}
            #abh-root input[type=search]::-webkit-search-cancel-button{display:none}
            #abh-root .abh-clear{position:absolute;right:6px;top:6px;width:28px;height:28px;border:0;border-radius:7px;background:transparent;color:var(--abh-muted);font-size:17px;padding:0}
            #abh-root .abh-clear:hover{background:var(--abh-line);color:var(--abh-ink)}
            #abh-root .abh-primary,#abh-root .abh-stop{height:40px;border-radius:10px;padding:8px 18px;white-space:nowrap;font-weight:600}
            #abh-root .abh-primary{border:1px solid var(--abh-accent);color:#fff;background:var(--abh-accent);box-shadow:0 2px 6px rgba(79,70,229,.25)}
            #abh-root .abh-primary:hover:not(:disabled){background:var(--abh-accent-hover);border-color:var(--abh-accent-hover)}
            #abh-root .abh-stop{border:1px solid var(--abh-line);color:var(--abh-ink);background:var(--abh-surface)}
            #abh-root .abh-stop:hover:not(:disabled){background:var(--abh-soft)}
            #abh-root .abh-filters{display:flex;align-items:center;gap:10px;padding:0 28px 14px;flex-shrink:0;flex-wrap:wrap}
            #abh-root .abh-filters select{max-width:230px;min-height:34px;border:1px solid var(--abh-line);border-radius:8px;padding:5px 28px 5px 11px;background:var(--abh-soft);color:var(--abh-ink);font-size:12px;font-weight:500}
            #abh-root .abh-filters select:hover{border-color:#cbd5e1}
            #abh-root .abh-result-count{margin-left:auto;color:var(--abh-muted);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
            #abh-root .abh-status{margin:0 28px 14px;padding:9px 14px;border:1px solid var(--abh-line);border-radius:10px;background:var(--abh-soft);color:var(--abh-muted);font-size:12px;font-weight:500;flex-shrink:0;overflow-wrap:anywhere}
            #abh-root .abh-status[data-type=running]{color:var(--abh-accent);border-color:var(--abh-accent-border);background:var(--abh-accent-soft)}
            #abh-root .abh-status[data-type=done]{color:#047857;border-color:#a7f3d0;background:#ecfdf5}
            #abh-root .abh-status[data-type=warning]{color:#b45309;border-color:#fde68a;background:#fffbeb}
            #abh-root .abh-table-wrap{flex:1;min-height:0;overflow:auto;border-top:1px solid var(--abh-line);overscroll-behavior:contain}
            #abh-root table{width:100%;min-width:780px;border-collapse:separate;border-spacing:0;table-layout:fixed;margin:0;color:var(--abh-ink);font-size:13px}
            #abh-root th{position:sticky;top:0;z-index:1;background:var(--abh-soft);color:var(--abh-muted);font-size:11px;font-weight:700;letter-spacing:.02em;border-bottom:1px solid var(--abh-line);text-align:left;padding:11px 18px;white-space:nowrap}
            #abh-root th:nth-child(1){width:18%}#abh-root th:nth-child(2){width:19%}#abh-root th:nth-child(3){width:31%}#abh-root th:nth-child(4){width:18%}#abh-root th:nth-child(5){width:14%}
            #abh-root td{vertical-align:top;border-bottom:1px solid var(--abh-line);padding:15px 18px;overflow-wrap:anywhere;background:var(--abh-surface);transition:background .1s}
            #abh-root tbody tr:hover td{background:var(--abh-soft)}
            #abh-root .abh-person{font-weight:700;color:var(--abh-ink)}
            #abh-root a.abh-person:hover{color:var(--abh-accent)}
            #abh-root .abh-date{font-size:12px;font-variant-numeric:tabular-nums;white-space:normal;font-weight:500}
            #abh-root .abh-muted{color:var(--abh-muted);font-weight:400}
            #abh-root .abh-reason{white-space:pre-wrap;line-height:1.65;color:var(--abh-ink)}
            #abh-root .abh-links{display:flex;align-items:flex-start;flex-direction:column;gap:5px;font-size:12px}
            #abh-root .abh-links a{display:inline-flex;align-items:center;gap:4px;background:var(--abh-accent-soft);border:1px solid var(--abh-accent-border);color:var(--abh-accent);border-radius:6px;padding:2px 8px;font-weight:600;transition:background .15s}
            #abh-root .abh-links a:hover{text-decoration:none;background:#e0e7ff}
            #abh-root .abh-mod-badge{display:inline-block;background:var(--abh-soft);border:1px solid var(--abh-line);color:var(--abh-ink);border-radius:6px;padding:2px 8px;font-size:12px;font-weight:600}
            #abh-root .abh-mod-badge:hover{border-color:var(--abh-accent-border);color:var(--abh-accent);text-decoration:none}
            #abh-root .abh-empty{display:flex;min-height:240px;align-items:center;justify-content:center;flex-direction:column;gap:8px;padding:24px;color:var(--abh-muted);text-align:center;white-space:normal}
            #abh-root .abh-empty strong{color:var(--abh-ink);font-size:15px;font-weight:700}#abh-root .abh-empty>span:last-child{font-size:12px}
            #abh-root .abh-empty-icon{display:flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:14px;background:var(--abh-soft);border:1px solid var(--abh-line);font-size:24px;color:var(--abh-muted);margin-bottom:4px}
            #abh-root .abh-foot{display:flex;justify-content:space-between;gap:15px;padding:11px 28px;border-top:1px solid var(--abh-line);font-size:11px;color:var(--abh-muted);background:var(--abh-soft);flex-shrink:0}
            #abh-root .abh-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
            @media(prefers-color-scheme:dark){
                #abh-root{--abh-accent:#818cf8;--abh-accent-hover:#6366f1;--abh-accent-soft:rgba(99,102,241,.14);--abh-accent-border:rgba(129,140,248,.3);--abh-ink:#f1f5f9;--abh-muted:#94a3b8;--abh-line:#1e293b;--abh-surface:#0f172a;--abh-soft:#1e293b;color-scheme:dark}
                #abh-root .abh-dialog{border-color:#334155;box-shadow:0 25px 60px -15px rgba(0,0,0,.7)}
                #abh-root .abh-primary{background:#6366f1;color:#fff;border-color:#6366f1}
                #abh-root .abh-primary:hover:not(:disabled){background:#4f46e5;border-color:#4f46e5}
                #abh-root .abh-status[data-type=done]{color:#6ee7b7;background:rgba(16,185,129,.12);border-color:rgba(52,211,153,.3)}
                #abh-root .abh-status[data-type=warning]{color:#fcd34d;background:rgba(245,158,11,.12);border-color:rgba(251,191,36,.3)}
                #abh-root .abh-links a:hover{background:rgba(99,102,241,.24)}
            }
            @media(max-width:700px){
                #abh-root{padding:10px}#abh-root .abh-dialog{height:94dvh;border-radius:16px}#abh-root .abh-head{padding:18px 16px 14px}#abh-root h2{font-size:19px}#abh-root .abh-description{font-size:12px}
                #abh-root .abh-overview{padding:14px 16px 0;gap:8px}#abh-root .abh-stat{display:block;padding:10px 12px;font-size:11px}#abh-root .abh-stat strong{display:block;margin-top:4px;font-size:20px}
                #abh-root .abh-toolbar{padding:12px 16px 10px;gap:8px;flex-wrap:wrap}#abh-root .abh-search{flex-basis:100%}#abh-root .abh-primary{flex:1}#abh-root .abh-filters{padding:0 16px 12px;gap:7px}#abh-root .abh-filters select{max-width:calc(50% - 4px);flex:1}#abh-root .abh-result-count{width:100%;margin-left:0}#abh-root .abh-status{margin:0 16px 12px}#abh-root .abh-foot{padding:10px 16px;font-size:10px}#abh-launch{right:15px;bottom:15px}
            }
        `;
        document.head.appendChild(style);
        const root = document.createElement('div');
        root.id = 'abh-root';
        root.hidden = true;
        root.innerHTML = `<section class="abh-dialog" role="dialog" aria-modal="true" aria-labelledby="abh-title" aria-describedby="abh-description">
            <header class="abh-head"><div><div class="abh-eyebrow" title="${esc(channel)}">${esc(channelLabel)} · 차단 기록</div><h2 id="abh-title">차단 내역</h2><p class="abh-description" id="abh-description">모든 차단 내역의 닉네임, 기간, 사유와 처리 관리자를 확인하세요.</p></div><button type="button" class="abh-close" id="abh-close" aria-label="조회 창 닫기">×</button></header>
            <div class="abh-overview"><div class="abh-stat"><span>수집한 내역</span><strong id="abh-total">0</strong></div><div class="abh-stat"><span>검색 결과</span><strong id="abh-visible">0</strong></div><div class="abh-stat"><span>확인한 페이지</span><strong id="abh-pages">0</strong></div></div>
            <div class="abh-toolbar"><div class="abh-search"><span class="abh-search-icon" aria-hidden="true">⌕</span><label for="abh-search" class="abh-sr-only">닉네임, 사유, 관리자, 날짜 검색</label><input id="abh-search" type="search" placeholder="닉네임, 사유, 관리자, 날짜 검색" autocomplete="off"><button id="abh-clear" class="abh-clear" type="button" aria-label="검색어 지우기" hidden>×</button></div><button id="abh-collect" type="button" class="abh-primary">수집 시작</button><button id="abh-stop" type="button" class="abh-stop" hidden>모은 내역 지우기</button></div>
            <div class="abh-filters"><label for="abh-moderator" class="abh-sr-only">차단 관리자 필터</label><select id="abh-moderator"><option value="">모든 관리자</option></select><label for="abh-sort" class="abh-sr-only">정렬</label><select id="abh-sort"><option value="start-desc">최근 차단순</option><option value="start-asc">오래된 차단순</option><option value="end-asc">해제 예정일순</option><option value="name">닉네임순</option></select><span id="abh-result-count" class="abh-result-count">0건 표시 / 전체 0건</span></div>
            <div id="abh-status" class="abh-status" role="status" aria-live="polite"></div>
            <div class="abh-table-wrap" tabindex="0" role="region" aria-label="차단 내역 표"><table><caption class="abh-sr-only">수집한 전체 차단 내역</caption><thead><tr><th scope="col">닉네임</th><th scope="col">차단 기간</th><th scope="col">사유</th><th scope="col">게시물 · 댓글 · 기록</th><th scope="col">차단 관리자</th></tr></thead><tbody id="abh-body"></tbody></table></div>
            <footer class="abh-foot"><span>직접 연 페이지만 모으며, 이 브라우저에 24시간 보관합니다.</span><span>날짜 · 한국 시간 (KST)</span></footer>
        </section>`;
        document.body.appendChild(root);
        const launch = document.createElement('button');
        launch.id = 'abh-launch';
        launch.type = 'button';
        launch.textContent = '차단 내역 조회';
        launch.setAttribute('aria-controls', 'abh-root');
        launch.setAttribute('aria-expanded', 'false');
        launch.onclick = () => setOpen(true);
        document.body.appendChild(launch);

        $('#abh-close').onclick = () => setOpen(false);
        root.addEventListener('click', (event) => { if (event.target === root) setOpen(false); });
        document.addEventListener('keydown', (event) => {
            if (!state.open) return;
            if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
            if (event.key !== 'Tab') return;
            const focusable = $$('button:not(:disabled), a[href], input, select, [tabindex="0"]', root).filter((node) => !node.hidden && node.getClientRects().length);
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (!root.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); }
            else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        });
        $('#abh-collect').onclick = collectStep;
        $('#abh-stop').onclick = clearCollection;
        $('#abh-search').oninput = (event) => { state.query = event.target.value; renderRows(); };
        $('#abh-clear').onclick = () => { state.query = ''; $('#abh-search').value = ''; renderRows(); $('#abh-search').focus(); };
        $('#abh-moderator').onchange = (event) => { state.moderator = event.target.value; renderRows(); };
        $('#abh-sort').onchange = (event) => { state.sort = event.target.value; renderRows(); };
        setStatus(state.status);
        renderRows();
        syncControls();
        resumeCollection();
        runLookupPage();
    }

    function canonicalUser(value) {
        if (!value) return '';
        try {
            const url = new URL(value, location.origin);
            if (url.origin !== location.origin || !/^\/u\/@/.test(url.pathname)) return '';
            return decodeURIComponent(url.pathname).normalize('NFC').replace(/\/$/, '');
        } catch (_) { return ''; }
    }

    function sameUser(first, second) {
        const path = canonicalUser(first);
        return !!path && path === canonicalUser(second);
    }

    const appeal = {
        author: null, rows: [], pages: 0, complete: false, running: false, busy: false,
        controller: null, pending: null, actions: null, status: '', statusType: 'idle', drafts: new Map(),
        profileIndex: new Map(), indexedRows: null, indexedLength: 0,
        mutatedAt: 0, mutating: false, activeRow: null, channelChanging: false,
    };

    // ON/OFF 설정만 저장합니다. 차단 내역이나 조회 결과는 저장하지 않습니다.
    const APPEAL_ENABLED_KEY = 'arca-block-history:appeal-enabled:v1';
    const scriptStorage = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
    const appealToggle = { enabled: false, offLatch: false, saveFailed: false, blockAutoEnable: false, deferredEnabled: null, resumeAfterAbort: false };

    function preferenceBoolean(value) {
        if (value === true || value === 'true') return true;
        if (value === false || value === 'false') return false;
        return null;
    }

    function readAppealEnabled(migrate = false) {
        if (appealToggle.blockAutoEnable) return false;
        try {
            let localValue;
            let localMissing = false;
            let localFailed = false;
            try {
                const raw = window.localStorage.getItem(APPEAL_ENABLED_KEY);
                localMissing = raw === null;
                localValue = localMissing ? null : preferenceBoolean(raw);
            } catch (_) { localFailed = true; }
            let saved;
            let scriptFailed = false;
            if (scriptStorage) {
                try { saved = GM_getValue(APPEAL_ENABLED_KEY, undefined); }
                catch (_) { scriptFailed = true; }
            }
            const scriptValue = saved === undefined ? null : preferenceBoolean(saved);
            // 어느 저장소에든 OFF가 남아 있으면 오래된 ON 값보다 우선합니다.
            if (localValue === false || scriptValue === false) {
                if (scriptStorage && saved === undefined && !scriptFailed && migrate) {
                    try { GM_setValue(APPEAL_ENABLED_KEY, false); } catch (_) { /* 브라우저의 OFF는 유지 */ }
                }
                return false;
            }
            if (scriptFailed || (saved !== undefined && scriptValue === null)
                || (!localFailed && !localMissing && localValue === null)) throw new Error('ON/OFF 설정 확인 실패');
            if (scriptStorage) {
                if (scriptValue === true) return true;
                // 설정이 삭제되어도 실행 중인 탭을 자동으로 켜지 않습니다.
                if (!migrate) return false;
            }
            if (localFailed) throw new Error('ON/OFF 설정 확인 실패');
            if (localMissing && !migrate) return appealToggle.enabled;
            const enabled = localMissing ? true : localValue;
            if (scriptStorage) GM_setValue(APPEAL_ENABLED_KEY, enabled);
            return enabled;
        } catch (_) {
            appealToggle.saveFailed = true;
            appealToggle.blockAutoEnable = true;
            return false;
        }
    }

    if (isAppealRoute) {
        appealToggle.enabled = readAppealEnabled(true);
        appealToggle.offLatch = !appealToggle.enabled;
    }

    function recheckAppealEnabled() {
        const enabled = appealToggle.offLatch ? false : readAppealEnabled();
        if (enabled !== appealToggle.enabled || appealToggle.deferredEnabled !== null) applyAppealEnabled(enabled);
        else syncAppealToggle();
    }

    function requireAppealLookupEnabled() {
        if (!isAppealRoute) return;
        if (appeal.channelChanging) throw abortError();
        recheckAppealEnabled();
        if (!appealToggle.enabled) throw abortError();
    }

    function syncAppealToggle() {
        const button = $('#abh-toggle-button');
        if (!button) return;
        const locked = appeal.busy || !!appeal.pending || appeal.channelChanging;
        if (!locked && appealToggle.deferredEnabled !== null) {
            const enabled = appealToggle.deferredEnabled;
            appealToggle.deferredEnabled = null;
            applyAppealEnabled(enabled);
            return;
        }
        const label = `차단조회 ${appealToggle.enabled ? 'ON' : 'OFF'}`;
        if (button.textContent !== label) button.textContent = label;
        button.setAttribute('aria-checked', String(appealToggle.enabled));
        button.disabled = locked;
        const channelSelect = $('#abh-channel-select');
        if (channelSelect) channelSelect.disabled = locked;
        button.title = locked ? '진행 중인 차단 처리와 결과 확인이 끝난 뒤 변경할 수 있습니다.'
            : `${appealToggle.enabled ? '차단 조회 끄기' : '차단 조회 켜기'}${appealToggle.saveFailed ? ' · 이 브라우저에서 설정을 저장할 수 없습니다.' : ''}`;
        const note = $('#abh-toggle-note');
        if (note) {
            note.hidden = !appealToggle.saveFailed;
            note.textContent = appealToggle.saveFailed ? '설정을 저장·확인하지 못해 자동 조회를 껐습니다.' : '';
        }
    }

    function applyAppealEnabled(enabled, persist = false) {
        if (appeal.channelChanging) return;
        if (appeal.busy || appeal.pending) {
            appealToggle.deferredEnabled = enabled;
            syncAppealToggle();
            return;
        }
        appealToggle.enabled = enabled;
        if (persist) {
            try {
                let localConfirmed = false;
                let localConflicts = false;
                let scriptConfirmed = false;
                try { window.localStorage.setItem(APPEAL_ENABLED_KEY, String(enabled)); } catch (_) { /* 스크립트 저장소도 확인 */ }
                try {
                    const raw = window.localStorage.getItem(APPEAL_ENABLED_KEY);
                    localConfirmed = preferenceBoolean(raw) === enabled;
                    localConflicts = raw !== null && preferenceBoolean(raw) !== enabled;
                } catch (_) { /* GM 저장 결과로 판단 */ }
                if (scriptStorage) {
                    try {
                        GM_setValue(APPEAL_ENABLED_KEY, enabled);
                        scriptConfirmed = preferenceBoolean(GM_getValue(APPEAL_ENABLED_KEY, undefined)) === enabled;
                    } catch (_) { /* 브라우저 저장 결과도 확인 */ }
                }
                const stored = enabled
                    ? (scriptStorage ? scriptConfirmed && !localConflicts : localConfirmed)
                    : localConfirmed || scriptConfirmed;
                if (!stored) throw new Error('ON/OFF 설정 저장 확인 실패');
                appealToggle.saveFailed = false;
                appealToggle.blockAutoEnable = false;
            } catch (_) {
                appealToggle.saveFailed = true;
                appealToggle.blockAutoEnable = true;
                appealToggle.enabled = enabled = false;
            }
        }
        appealToggle.offLatch = !enabled;
        syncAppealToggle();
        if (!isAppeal) return;
        const panel = $('#abh-appeal');
        if (!enabled) {
            appealToggle.resumeAfterAbort = false;
            appeal.complete = false;
            appeal.rows = [];
            appeal.controller?.abort();
            if (panel) { panel.hidden = true; $('#aba-results').replaceChildren(); syncAppealControls(); }
            return;
        }
        if (!panel) { mountAppeal(); return; }
        panel.hidden = false;
        if (appeal.running) {
            if (appeal.controller?.signal.aborted) appealToggle.resumeAfterAbort = true;
        } else if (appeal.author?.profileUrl) lookupAppeal();
    }

    function changeAppealChannel() {
        const select = $('#abh-channel-select');
        if (!select) return;
        const nextChannel = select.value;
        if (appeal.busy || appeal.pending || appeal.channelChanging || !configuredChannels.includes(nextChannel)) {
            select.value = channel;
            return;
        }
        if (nextChannel === channel) return;
        const note = $('#abh-channel-note');
        let localSaved = false;
        let scriptSaved = false;
        try {
            window.localStorage.setItem(CHANNEL_SELECTION_KEY, nextChannel);
            localSaved = window.localStorage.getItem(CHANNEL_SELECTION_KEY) === nextChannel;
        } catch (_) { /* GM 저장도 시도 */ }
        try {
            if (typeof GM_setValue === 'function' && typeof GM_getValue === 'function') {
                GM_setValue(CHANNEL_SELECTION_KEY, nextChannel);
                scriptSaved = GM_getValue(CHANNEL_SELECTION_KEY, '') === nextChannel;
            }
        } catch (_) { /* 브라우저 저장 결과도 확인 */ }
        const saved = (localSaved || scriptSaved) && selectedChannel() === nextChannel;
        if (!saved) {
            select.value = channel;
            note.textContent = '채널 선택을 저장하지 못했습니다. 다시 선택해 주세요.';
            return;
        }
        appeal.channelChanging = true;
        appealToggle.resumeAfterAbort = false;
        appeal.complete = false;
        appeal.controller?.abort();
        syncAppealToggle();
        if ($('#abh-appeal')) syncAppealControls();
        note.textContent = `${displayChannel(nextChannel)} 채널로 전환합니다…`;
        window.location.reload();
    }

    function mountAppealToggle() {
        const style = document.createElement('style');
        style.id = 'abh-toggle-style';
        style.textContent = `
            #abh-toggle{--abt-accent:#4f46e5;--abt-bg:#ffffff;--abt-soft:#f8fafc;--abt-line:#e2e8f0;--abt-ink:#0f172a;--abt-muted:#64748b;margin-bottom:12px;padding:12px 14px;border:1px solid var(--abt-line);border-radius:12px;background:var(--abt-bg);color:var(--abt-ink);font:13px/1.5 "Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,"Segoe UI","Malgun Gothic",sans-serif;box-shadow:0 1px 3px rgba(15,23,42,.04)}
            #abh-toggle-button{display:inline-flex;align-items:center;gap:8px;cursor:pointer;background:var(--abt-soft);border:1px solid var(--abt-line);border-radius:999px;margin:0;padding:5px 12px 5px 9px;color:var(--abt-ink);font:600 12px/1.2 inherit;text-align:left;transition:all .15s ease}
            #abh-toggle-button::before{content:"";width:8px;height:8px;border-radius:50%;background:#94a3b8;transition:background .15s ease,box-shadow .15s ease}
            #abh-toggle-button[aria-checked="true"]{background:#eef2ff;border-color:#c7d2fe;color:#4338ca}
            #abh-toggle-button[aria-checked="true"]::before{background:#4f46e5;box-shadow:0 0 0 3px rgba(79,70,229,.2)}
            #abh-toggle-button:hover:not(:disabled){border-color:#cbd5e1}
            #abh-toggle-button:disabled{cursor:not-allowed;opacity:.55}
            #abh-toggle-button:focus-visible{outline:2px solid var(--abt-accent);outline-offset:2px}
            #abh-toggle-note{display:block;max-width:240px;margin-top:6px;font-size:11px;line-height:1.45;color:#d97706}
            #abh-toggle-note[hidden]{display:none!important}
            #abh-toggle-version{font-size:11px;color:var(--abt-muted);margin-left:8px;font-weight:500}
            #abh-channel-control{display:block;margin:10px 0 0;padding-top:10px;border-top:1px solid var(--abt-line);font-size:11px;font-weight:600;color:var(--abt-muted);line-height:1.4}
            #abh-channel-select{display:block;width:100%;max-width:240px;min-width:150px;margin:5px 0 4px;padding:6px 10px;border:1px solid var(--abt-line);border-radius:8px;background:var(--abt-soft);color:var(--abt-ink);font:500 12px/1.4 inherit;cursor:pointer}
            #abh-channel-select:focus{outline:2px solid var(--abt-accent);border-color:transparent}
            #abh-channel-select:disabled{opacity:.55;cursor:not-allowed}
            #abh-channel-note{display:block;max-width:240px;font-size:10px;font-weight:400;line-height:1.4;color:var(--abt-muted)}
            #abh-toggle.abh-toggle-floating{position:fixed;right:18px;bottom:18px;z-index:2147483644;margin:0;box-shadow:0 12px 30px -6px rgba(15,23,42,.22)}
            @media(prefers-color-scheme:dark){
                #abh-toggle{--abt-accent:#818cf8;--abt-bg:#0f172a;--abt-soft:#1e293b;--abt-line:#334155;--abt-ink:#f1f5f9;--abt-muted:#94a3b8}
                #abh-toggle-button[aria-checked="true"]{background:rgba(99,102,241,.18);border-color:rgba(129,140,248,.35);color:#c7d2fe}
                #abh-toggle-button[aria-checked="true"]::before{background:#818cf8;box-shadow:0 0 0 3px rgba(129,140,248,.25)}
                #abh-toggle-note{color:#fbbf24}
            }
        `;
        document.head.appendChild(style);
        const container = document.createElement('div');
        container.id = 'abh-toggle';
        const button = document.createElement('button');
        button.id = 'abh-toggle-button';
        button.type = 'button';
        button.setAttribute('role', 'switch');
        button.setAttribute('aria-label', '채문게 차단 조회');
        button.onclick = () => applyAppealEnabled(!appealToggle.enabled, true);
        container.appendChild(button);
        const version = document.createElement('span');
        version.id = 'abh-toggle-version';
        version.textContent = 'v1.3.1';
        container.appendChild(version);
        const note = document.createElement('small');
        note.id = 'abh-toggle-note';
        note.setAttribute('role', 'status');
        container.appendChild(note);
        if (configuredChannels.length > 1) {
            const label = document.createElement('label');
            label.id = 'abh-channel-control';
            label.htmlFor = 'abh-channel-select';
            label.appendChild(document.createTextNode('조회 채널'));
            const select = document.createElement('select');
            select.id = 'abh-channel-select';
            configuredChannels.forEach((id) => {
                const option = document.createElement('option');
                option.value = id;
                option.textContent = displayChannel(id);
                option.title = id;
                select.appendChild(option);
            });
            select.value = channel;
            select.addEventListener('change', changeAppealChannel);
            label.appendChild(select);
            const channelNote = document.createElement('small');
            channelNote.id = 'abh-channel-note';
            channelNote.setAttribute('role', 'status');
            channelNote.textContent = '변경하면 선택을 저장하고 새로고침합니다.';
            label.appendChild(channelNote);
            container.appendChild(label);
        }
        function placeToggle() {
            const sidebar = $('aside.sidebar.right-sidebar');
            let visible = !!sidebar;
            for (let node = sidebar; node && visible; node = node.parentElement) {
                const css = getComputedStyle(node);
                if (node.hidden || css.display === 'none' || css.visibility === 'hidden') visible = false;
            }
            if (visible) {
                if (container.className !== 'sidebar-item') container.className = 'sidebar-item';
                if (sidebar.firstElementChild !== container) sidebar.prepend(container);
            } else {
                if (container.className !== 'sidebar-item abh-toggle-floating') container.className = 'sidebar-item abh-toggle-floating';
                if (container.parentElement !== document.body) document.body.appendChild(container);
            }
        }
        placeToggle();
        syncAppealToggle();
        window.addEventListener('resize', placeToggle);
        new MutationObserver(placeToggle).observe(document.body, { childList: true, subtree: true });
        if (scriptStorage && typeof GM_addValueChangeListener === 'function') {
            GM_addValueChangeListener(APPEAL_ENABLED_KEY, (_key, _oldValue, value, remote) => {
                if (!remote) return;
                const enabled = preferenceBoolean(value);
                if (enabled === true) {
                    appealToggle.blockAutoEnable = false;
                    if (!readAppealEnabled()) return;
                }
                if (enabled !== null) { appealToggle.saveFailed = false; appealToggle.blockAutoEnable = false; }
                applyAppealEnabled(enabled === true);
            });
        }
        window.addEventListener('storage', (event) => {
            if (event.key !== APPEAL_ENABLED_KEY) return;
            try { if (event.storageArea !== window.localStorage) return; } catch (_) { return; }
            const enabled = preferenceBoolean(event.newValue);
            if (enabled === null) return;
            if (enabled) {
                appealToggle.blockAutoEnable = false;
                if (!readAppealEnabled()) return;
            }
            appealToggle.saveFailed = false;
            appealToggle.blockAutoEnable = false;
            if (enabled !== appealToggle.enabled || appealToggle.deferredEnabled !== null) applyAppealEnabled(enabled);
        });
        window.addEventListener('pageshow', recheckAppealEnabled);
        window.addEventListener('focus', recheckAppealEnabled);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) recheckAppealEnabled(); });
    }

    function setAppealStatus(text, type = 'running') {
        appeal.status = text;
        appeal.statusType = type;
        const node = $('#aba-status');
        if (node) { node.textContent = text; node.dataset.type = type; }
    }


    function lookupSearchUrls(doc, currentUrl, targetProfile) {
        const name = (canonicalUser(targetProfile).match(/^\/u\/@([^/]+)/) || [])[1];
        if (!name) return [];
        const urls = [];
        for (const form of $$('form', doc)) {
            if ((form.getAttribute('method') || 'GET').toUpperCase() !== 'GET') continue;
            const action = listUrl(form.getAttribute('action') || currentUrl, currentUrl);
            if (!action) continue;
            const controls = $$('input[name], select[name]', form).filter((input) => !input.disabled);
            const input = controls.find((control) => {
                if (control.tagName !== 'INPUT' || !['text', 'search'].includes(control.type)) return false;
                const hint = `${control.placeholder || ''} ${control.getAttribute('aria-label') || ''} ${(Array.from(control.labels || []).map(cleanText)).join(' ')}`;
                return /^(?:target|nickname|username|user|author)$/i.test(control.name)
                    || (/^(?:q|query|search|keyword)$/i.test(control.name) && /닉네임|작성자|사용자|회원|이용자/.test(hint));
            });
            if (!input) continue;
            const url = new URL(action);
            for (const control of controls) {
                if (control === input || !control.value || /csrf|token|auth|secret|password|action|operation|command|method|before|after|page/i.test(control.name)) continue;
                if (['checkbox', 'radio'].includes(control.type) && !control.checked) continue;
                if (['submit', 'button', 'file', 'password'].includes(control.type)) continue;
                url.searchParams.set(control.name, control.value);
            }
            for (const key of Array.from(url.searchParams.keys())) {
                if (/csrf|token|auth|secret|password|action|operation|command|method|before|after|page/i.test(key)) url.searchParams.delete(key);
            }
            url.searchParams.set(input.name, name);
            const safe = listUrl(url.href);
            if (safe && safe !== listUrl(currentUrl)) urls.push(safe);
        }
        return Array.from(new Set(urls));
    }


    const lookupDone = (lookup) => lookup?.status === 'matched' || lookup?.status === 'complete';

    // 해제·재차단은 기존 창에 탭 하나를 열어 처리한 뒤 닫는다. 크기 옵션을 주면 별도 창이 되므로 넣지 않는다.
    const WORK_WINDOW = 'abh-work';
    let workWindow = null;

    // 반드시 사용자의 클릭 안에서 호출한다.
    function openWork() {
        if (workWindow && !workWindow.closed) return;
        workWindow = window.open('about:blank', WORK_WINDOW);
        if (!workWindow) throw new Error('작업 탭이 차단되었습니다. 주소창에서 arca.live의 팝업을 허용해 주세요.');
    }

    function closeWork() {
        try { workWindow?.close(); } catch (_) { /* 이미 닫힘 */ }
        workWindow = null;
    }

    function requireWork() {
        if (!workWindow || workWindow.closed) throw new Error('작업 탭이 닫혀 진행을 멈췄습니다.');
    }

    // 작업 탭에서 실제 화면 이동을 실행하고, 새 화면이 다 열릴 때까지 기다린다.
    async function navigateWork(go) {
        requireWork();
        const marker = 'abhLeaving';
        try { workWindow.document.documentElement.dataset[marker] = '1'; } catch (_) { /* 아래에서 화면 변경 확인 */ }
        go();
        const limit = Date.now() + 20000;
        while (Date.now() < limit) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            requireWork();
            try {
                const doc = workWindow.document;
                if (doc.readyState === 'complete' && workWindow.location.href !== 'about:blank' && !doc.documentElement.dataset[marker]) return doc;
            } catch (_) { /* 이동 중 */ }
        }
        throw new Error('작업 탭의 응답 시간이 초과되었습니다.');
    }

    function showStep(text, buttons) {
        const node = $('#aba-step');
        node.hidden = !text;
        node.innerHTML = text ? `<p style="white-space:pre-line">${esc(text)}</p><div class="aba-pending-actions">${buttons.map(([label], index) => `<button type="button" data-step="${index}">${esc(label)}</button>`).join('')}</div>` : '';
        $$('button', node).forEach((button) => { button.onclick = () => { showStep(''); buttons[Number(button.dataset.step)][1](); }; });
    }

    // 브라우저 확인 창 대신 패널에서 확인받는다. 확인 클릭이 있어야 작업 탭을 띄울 수 있다.
    function confirmStep(text, label) {
        return new Promise((resolve, reject) => {
            showStep(text, [
                [label, () => { try { openWork(); resolve(true); } catch (error) { reject(error); } }],
                ['취소', () => resolve(false)],
            ]);
            $('#aba-step').scrollIntoView({ block: 'nearest' });
        });
    }

    function createLookup(options) {
        const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        saveLookup({
            id, channel, target: appeal.author.profileUrl, name: appeal.author.name, single: false,
            at: Date.now(), status: 'open', rows: [], links: {}, pages: 0, skipped: 0, next: '', search: '', ...options,
        });
        return id;
    }

    // 백그라운드 탭 하나에 조회를 맡기고 진행 상황만 받는다. 클릭이나 팝업 허용이 필요 없다.
    async function runLookupTab({ url, single = false, signal = new AbortController().signal, onProgress = () => {} }) {
        if (typeof GM_openInTab !== 'function') throw new Error('스크립트의 새 탭 권한(GM_openInTab)이 없습니다. 스크립트를 다시 설치해 주세요.');
        const id = createLookup({ auto: true, single });
        let closed = false;
        const tab = GM_openInTab(`${listUrl(url) || listUrl(BASE_PATH)}#abh-lookup=${id}`, { active: false, insert: true, setParent: true });
        if (tab) tab.onclose = () => { closed = true; };
        const stop = () => {
            writeStore(CANCEL_KEY, LOOKUP_TTL, id, { at: Date.now() });
            try { tab?.close(); } catch (_) { /* 이미 닫힘 */ }
        };
        signal.addEventListener('abort', stop, { once: true });
        let pages = 0;
        let limit = Date.now() + PAGE_TIMEOUT;
        try {
            for (;;) {
                if (signal.aborted) throw abortError();
                const wasClosed = closed;
                const lookup = readLookup(id);
                if (!lookup) throw new Error('조회 시간이 지났습니다. 다시 조회해 주세요.');
                if (lookup.status === 'error') throw new Error(lookup.message);
                if (lookup.pages !== pages) {
                    pages = lookup.pages;
                    limit = Date.now() + PAGE_TIMEOUT;
                    onProgress(lookup);
                }
                if (lookupDone(lookup)) return lookup;
                if (wasClosed) throw new Error('조회 탭이 닫혀 진행을 멈췄습니다.');
                if (Date.now() > limit) throw new Error('차단 목록을 읽지 못했습니다. 로그인과 채널 권한을 확인해 주세요.');
                await delay(300, signal);
            }
        } finally {
            signal.removeEventListener('abort', stop);
            stop();
        }
    }

    async function runLookup({ url = BASE_PATH, single = false, signal = new AbortController().signal, onProgress = () => {} } = {}) {
        const id = createLookup({ single });
        let target = listUrl(url) || listUrl(BASE_PATH);
        try {
            for (;;) {
                const before = readLookup(id)?.pages || 0;
                // 같은 주소에서 # 뒤만 바뀌면 새로 읽지 않으므로 빈 화면을 거쳐 연다.
                requireWork();
                workWindow.location.replace('about:blank');
                for (let i = 0; i < 25; i++) {
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    requireWork();
                    try { if (workWindow.location.href === 'about:blank') break; } catch (_) { /* 이동 중 */ }
                }
                await navigateWork(() => window.open(`${target}#abh-lookup=${id}`, WORK_WINDOW));
                const limit = Date.now() + 10000;
                let lookup = readLookup(id);
                while (lookup && lookup.status === 'open' && lookup.pages === before) {
                    if (signal.aborted) throw abortError();
                    if (Date.now() > limit) throw new Error('차단 목록을 읽지 못했습니다. 로그인과 채널 권한을 확인해 주세요.');
                    requireWork();
                    await new Promise((resolve) => setTimeout(resolve, 200));
                    lookup = readLookup(id);
                }
                if (signal.aborted) throw abortError();
                if (!lookup) throw new Error('조회 시간이 지났습니다. 다시 조회해 주세요.');
                if (lookup.status === 'error') throw new Error(lookup.message);
                onProgress(lookup);
                if (lookupDone(lookup)) return lookup;
                if (!lookup.next && !lookup.search) throw new Error('다음 페이지를 찾지 못해 전체 확인을 끝내지 못했습니다.');
                // 변경 결과가 첫 페이지에 없으면, 탭을 닫아 이 화면으로 돌아온 뒤 사용자에게 묻는다.
                closeWork();
                target = await new Promise((resolve, reject) => {
                    const onAbort = () => { showStep(''); reject(abortError()); };
                    signal.addEventListener('abort', onAbort, { once: true });
                    const pick = (value) => () => { signal.removeEventListener('abort', onAbort); try { openWork(); resolve(value); } catch (error) { reject(error); } };
                    showStep(`${lookup.pages}페이지까지 확인했지만 이 작성자가 없습니다.${lookup.skipped ? ` 읽지 못한 항목 ${lookup.skipped}건.` : ''}`, [
                        ...(lookup.next ? [['다음 페이지 확인', pick(lookup.next)]] : []),
                        ...(lookup.search ? [['닉네임으로 검색', pick(lookup.search)]] : []),
                        ['그만하기', () => { signal.removeEventListener('abort', onAbort); reject(new Error('차단 목록 확인을 그만뒀습니다.')); }],
                    ]);
                });
            }
        } finally { showStep(''); }
    }

    // 이전에 이 작성자의 차단을 본 페이지가 있으면 그곳부터 연다.
    function lookupHint() {
        const rows = [...(latestLookup()?.rows || []), ...(readCollection()?.rows || [])];
        return rows.find((row) => sameUser(row.profileUrl, appeal.author.profileUrl))?.sourceUrl || BASE_PATH;
    }

    function latestLookup(after = 0) {
        return Object.values(readStore(LOOKUP_KEY, LOOKUP_TTL))
            .filter((lookup) => lookup.channel === channel && sameUser(lookup.target, appeal.author?.profileUrl)
                && !lookup.single && lookupDone(lookup) && lookup.at > after)
            .sort((a, b) => b.at - a.at)[0] || null;
    }

    // 처리 엔진이 쓰는 최신 차단 정보. 변경 요청 뒤에는 그 이후에 연 화면만 인정한다.
    async function scanForAction({ url, single = false } = {}) {
        requireAppealLookupEnabled();
        const cached = !url && latestLookup(appeal.mutatedAt);
        if (cached) return cached.rows;
        // 변경 전 확인은 지난번에 본 페이지부터, 변경 뒤 확인은 첫 페이지부터 연다.
        if (!appeal.mutating) return (await runLookupTab({ url: url || lookupHint(), single })).rows;
        return (await runLookup({ url: url || BASE_PATH, single })).rows;
    }

    // 해제 링크 이동과 차단 폼 제출을 작업 탭에서 실행하고, 오류 화면이면 멈춘다.
    async function navigateMutation(url, options) {
        appeal.mutatedAt = Date.now();
        appeal.mutating = true;
        const doc = await navigateWork(() => {
            if (options.method !== 'POST') { window.open(url, WORK_WINDOW); return; }
            const form = document.createElement('form');
            form.method = 'POST';
            form.action = url;
            form.target = WORK_WINDOW;
            form.hidden = true;
            for (const [name, value] of new URLSearchParams(options.body)) {
                const input = document.createElement('input');
                input.type = 'hidden'; input.name = name; input.value = value;
                form.appendChild(input);
            }
            document.body.appendChild(form);
            HTMLFormElement.prototype.submit.call(form);
            form.remove();
        });
        appeal.mutatedAt = Date.now();
        if ($('.error-code', doc)) throw new Error(`서버가 요청을 거부했습니다 · ${cleanText($('article', doc)).slice(0, 80)}`);
        if (/^\/u\/login/.test(new URL(doc.URL).pathname)) throw new Error('로그인이 필요합니다.');
    }

    function authorRows() {
        if (appeal.indexedRows !== appeal.rows || appeal.indexedLength !== appeal.rows.length) {
            appeal.profileIndex = new Map();
            for (const row of appeal.rows) {
                const key = canonicalUser(row.profileUrl);
                if (!key) continue;
                if (!appeal.profileIndex.has(key)) appeal.profileIndex.set(key, []);
                appeal.profileIndex.get(key).push(row);
            }
            appeal.indexedRows = appeal.rows;
            appeal.indexedLength = appeal.rows.length;
        }
        return appeal.profileIndex.get(canonicalUser(appeal.author?.profileUrl)) || [];
    }

    function syncAppealControls() {
        const locked = !appealToggle.enabled || appeal.running || appeal.busy || appeal.channelChanging;
        $('#aba-refresh').disabled = locked;
        $('#aba-stop').hidden = !appeal.running;
        $('#aba-stop').disabled = !!appeal.controller?.signal.aborted;
        $$('.aba-record button, .aba-record input, .aba-record select, .aba-record textarea', $('#abh-appeal')).forEach((node) => {
            node.disabled = locked || !!appeal.pending || !appeal.complete || node.dataset.available === 'false';
        });
        const retry = $('#aba-retry');
        if (retry) retry.disabled = locked;
        syncAppealToggle();
    }

    function renderAppealPending() {
        const node = $('#aba-pending');
        if (!appeal.pending) { node.hidden = true; node.innerHTML = ''; return; }
        const prepared = appeal.pending;
        node.hidden = false;
        node.innerHTML = `<strong>기간 조정 결과를 확인해야 합니다.</strong><p>${esc(prepared.row.name)} · ${esc(prepared.descriptor.label)} · ${esc(prepared.reason)}</p><p>해제 뒤 재차단이 완료되지 않았을 수 있습니다. 같은 원래 대상에 준비한 기간과 사유로 재시도할 수 있습니다.</p><div class="aba-pending-actions"><button type="button" id="aba-retry">같은 대상에 재차단 확인·재시도</button> <a href="${esc(listUrl(BASE_PATH))}" target="_blank" rel="noopener noreferrer">차단 목록 열기 ↗</a></div>`;
        $('#aba-retry').onclick = retryAppealAdjustment;
    }

    const durationOptions = [
        [3600, '1시간'], [21600, '6시간'], [86400, '1일'], [259200, '3일'], [604800, '7일'],
        [2592000, '30일'], [15552000, '180일'], [31536000, '1년'],
    ];

    function adjustmentSeconds(card) {
        const selected = $('.aba-duration', card).value;
        let seconds;
        if (selected === 'custom') {
            const amount = Number($('.aba-custom-value', card).value);
            const unit = Number($('.aba-custom-unit', card).value);
            if (!Number.isInteger(amount) || amount <= 0 || ![60, 3600, 86400].includes(unit)) throw new Error('직접 입력 기간은 1 이상의 정수로 입력해 주세요.');
            seconds = amount * unit;
        } else {
            seconds = Number(selected);
            if (!durationOptions.some(([value]) => value === seconds)) throw new Error('감경 후 기간을 선택해 주세요.');
        }
        if (!Number.isSafeInteger(seconds) || seconds < 300 || seconds > 31536000) throw new Error('기간은 5분 이상, 365일 이하로 입력해 주세요.');
        return seconds;
    }

    function adjustmentPreview(card, row) {
        $('.aba-custom', card).hidden = $('.aba-duration', card).value !== 'custom';
        $('.aba-custom-value', card).min = $('.aba-custom-unit', card).value === '60' ? '5' : '1';
        const preview = $('.aba-preview', card);
        let valid = false;
        try {
            const seconds = adjustmentSeconds(card);
            const endAt = Date.now() + seconds * 1000;
            if (!row.indefinite && (!Number.isFinite(row.endAt) || endAt >= row.endAt)) throw new Error('기존 종료일보다 이른 기간만 감경할 수 있습니다.');
            preview.textContent = `지금부터 적용 · 해제 예정 ${koreanTime.format(new Date(endAt))}`;
            preview.dataset.type = 'done';
            valid = true;
        } catch (error) { preview.textContent = error.message; preview.dataset.type = 'warning'; }
        const apply = $('.aba-apply', card);
        apply.dataset.available = String(valid);
        apply.disabled = !valid || !appealToggle.enabled || appeal.running || appeal.busy || appeal.channelChanging || !!appeal.pending || !appeal.complete;
    }

    function renderAppealRecords() {
        const rows = authorRows();
        const results = $('#aba-results');
        $$('.aba-record', results).forEach((card) => {
            appeal.drafts.set(card.dataset.key, {
                open: !$('.aba-editor', card).hidden, duration: $('.aba-duration', card).value,
                amount: $('.aba-custom-value', card).value, unit: $('.aba-custom-unit', card).value,
                reason: $('.aba-reason', card).value,
            });
        });
        results.innerHTML = rows.map((row) => `<article class="aba-record" data-key="${esc(row.key)}">
            <div class="aba-record-head"><strong>${esc(row.name)}</strong><span class="aba-badge">차단 #${esc(row.blockId || 'ID 없음')}</span></div>
            <dl><div><dt>차단 기간</dt><dd>${esc(row.startFull || row.startLabel)} ~ ${esc(row.endFull || row.endLabel)}</dd></div><div><dt>차단 사유</dt><dd>${esc(row.reason)}</dd></div><div><dt>처리 관리자</dt><dd>${row.moderatorUrl ? `<a href="${esc(row.moderatorUrl)}" target="_blank" rel="noopener noreferrer">${esc(row.moderator)}</a>` : esc(row.moderator || '정보 없음')}</dd></div><div><dt>원래 차단 대상</dt><dd>${row.links.length ? row.links.map((link) => `<a class="aba-link-pill" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.label)} ↗</a>`).join(' ') : '<span class="aba-muted">원문 링크 없음</span>'}</dd></div></dl>
            <div class="aba-record-actions"><button type="button" class="aba-adjust" aria-expanded="false" data-available="${!!row.links.length && !!row.unblockUrl}">기간 감경</button><button type="button" class="aba-release" data-available="${!!row.unblockUrl}">차단 해제</button>${row.unblockUrl ? '' : '<span class="aba-muted">해제 권한 또는 해제 링크 없음</span>'}</div>
            <div class="aba-editor" hidden><label>감경 후 기간 <span class="aba-muted">지금부터 적용 · 최소 5분</span><select class="aba-duration"><option value="">기간 선택</option>${durationOptions.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}<option value="custom">직접 입력</option></select></label><div class="aba-custom" hidden><label>기간 수치<input type="number" class="aba-custom-value" min="1" step="1" inputmode="numeric" value="1"></label><label>단위<select class="aba-custom-unit"><option value="86400">일</option><option value="3600">시간</option><option value="60">분</option></select></label></div><label>차단 사유<textarea class="aba-reason" rows="2" maxlength="1000">${esc(row.reason)}</textarea></label><div class="aba-preview">감경 후 기간을 선택해 주세요.</div><p class="aba-editor-note">기존 차단을 해제한 뒤, 위 원래 대상에 선택한 기간과 사유로 다시 차단합니다.</p><button type="button" class="aba-apply" data-available="false" disabled>이 기간으로 감경 적용</button></div>
        </article>`).join('') || `<div class="aba-empty">${appeal.running ? '작성자의 차단 내역을 찾고 있습니다…' : appeal.complete ? `${esc(channelLabel)} 차단 목록에 이 작성자와 일치하는 내역이 없습니다.` : '조회가 완료되지 않았습니다. 현재 목록을 다시 조회해 주세요.'}</div>`;
        $$('.aba-record', results).forEach((card) => {
            const row = rows.find((candidate) => candidate.key === card.dataset.key);
            const draft = appeal.drafts.get(card.dataset.key);
            if (draft) {
                $('.aba-editor', card).hidden = !draft.open;
                $('.aba-adjust', card).setAttribute('aria-expanded', String(draft.open));
                $('.aba-duration', card).value = draft.duration;
                $('.aba-custom-value', card).value = draft.amount;
                $('.aba-custom-unit', card).value = draft.unit;
                $('.aba-reason', card).value = draft.reason;
                if (draft.duration) adjustmentPreview(card, row);
            }
            $('.aba-adjust', card).onclick = () => {
                const editor = $('.aba-editor', card);
                editor.hidden = !editor.hidden;
                $('.aba-adjust', card).setAttribute('aria-expanded', String(!editor.hidden));
                if (!editor.hidden) $('.aba-duration', card).focus();
            };
            $('.aba-release', card).onclick = () => releaseAppealBlock(row);
            $('.aba-apply', card).onclick = () => applyAppealAdjustment(row, card);
            $$('.aba-duration, .aba-custom-value, .aba-custom-unit', card).forEach((input) => input.addEventListener('input', () => adjustmentPreview(card, row)));
        });
        renderAppealPending();
        syncAppealControls();
    }

    function showLookup(lookup) {
        appeal.rows = lookup.rows;
        appeal.pages = lookup.pages;
        appeal.complete = lookupDone(lookup);
        if (appeal.pending && appeal.rows.some((row) => row.blockId === appeal.pending.row.blockId && sameUser(row.profileUrl, appeal.pending.row.profileUrl))) {
            appeal.pending = null;
        }
        setAppealStatus(lookup.status === 'matched' ? `조회 완료 · ${lookup.pages}페이지 확인 후 차단 발견`
            : `조회 완료 · 전체 ${lookup.pages}페이지 확인 · 현재 작성자 차단 내역 없음`, 'done');
    }

    async function lookupAppeal(event) {
        recheckAppealEnabled();
        if (!appealToggle.enabled || !appeal.author?.profileUrl || appeal.running || appeal.busy || appeal.channelChanging) return;
        // 자동 실행이면 최근 결과를 먼저 쓰고, 없으면 바로 조회한다. 버튼을 누르면 항상 새로 조회한다.
        if (event?.type !== 'click') {
            const recent = latestLookup(appeal.mutatedAt);
            if (recent) { showLookup(recent); renderAppealRecords(); return; }
            if (document.hidden) {
                // 글을 백그라운드 탭으로 여러 개 열어도 실제로 볼 때 하나씩 조회한다.
                setAppealStatus('이 탭을 열면 자동으로 조회합니다.', 'idle');
                renderAppealRecords();
                document.addEventListener('visibilitychange', () => lookupAppeal(), { once: true });
                return;
            }
        }
        appeal.running = true;
        appeal.complete = false;
        appeal.rows = [];
        appeal.pages = 0;
        appeal.controller = new AbortController();
        appeal.mutating = false;
        setAppealStatus('작성자의 차단 내역을 조회합니다.');
        renderAppealRecords();
        try {
            showLookup(await runLookupTab({ url: lookupHint(), signal: appeal.controller.signal, onProgress: (lookup) => {
                appeal.pages = lookup.pages;
                setAppealStatus(`자동 조회 중 · 차단 목록 ${lookup.pages}페이지 확인`);
            } }));
        } catch (error) {
            setAppealStatus(`${appeal.controller.signal.aborted ? '조회 중단' : '조회 미완료'} · ${appeal.pages}페이지 확인 · ${error.message}`, 'warning');
        } finally {
            appeal.running = false;
            appeal.controller = null;
            renderAppealRecords();
            if (appealToggle.enabled && !appeal.channelChanging && appealToggle.resumeAfterAbort) {
                appealToggle.resumeAfterAbort = false;
                queueMicrotask(() => { if (appealToggle.enabled) lookupAppeal(); });
            }
        }
    }

    async function releaseAppealBlock(row) {
        if (!appealToggle.enabled || appeal.running || appeal.busy || appeal.channelChanging || !appeal.complete) return;
        appeal.busy = true;
        appeal.activeRow = row;
        appeal.mutating = false;
        syncAppealControls();
        try {
            if (!await confirmStep(`${channelConfirmation}의 ${row.name} 차단 #${row.blockId}을 해제합니다.\n\n기존 사유: ${row.reason}\n이 차단을 해제할까요?`, '차단 해제')) return;
            setAppealStatus('최신 차단 항목과 해제 권한을 확인합니다.');
            await appeal.actions.release(row);
            appeal.rows = appeal.rows.filter((candidate) => candidate.blockId !== row.blockId);
            setAppealStatus(`${row.name} 차단 #${row.blockId}이 원래 있던 목록 페이지에서 사라진 것을 확인했습니다.`, 'done');
        } catch (error) {
            appeal.complete = false;
            setAppealStatus(`해제 결과 확인 필요 · ${error.message} · 새로 조회해 상태를 확인해 주세요.`, 'warning');
        } finally { closeWork(); showStep(''); appeal.busy = false; appeal.activeRow = null; renderAppealRecords(); }
    }

    async function applyAppealAdjustment(row, card) {
        if (!appealToggle.enabled || appeal.running || appeal.busy || appeal.channelChanging || !appeal.complete) return;
        let seconds;
        const reason = $('.aba-reason', card).value.trim();
        try {
            seconds = adjustmentSeconds(card);
            if (!reason) throw new Error('차단 사유를 입력해 주세요.');
        } catch (error) { setAppealStatus(error.message, 'warning'); return; }
        appeal.busy = true;
        appeal.activeRow = row;
        appeal.mutating = false;
        syncAppealControls();
        setAppealStatus('원래 차단 대상과 제출할 요청을 확인합니다.');
        let mutationStarted = false;
        try {
            const prepared = await appeal.actions.prepare(row, seconds, reason);
            const until = koreanTime.format(new Date(Date.now() + seconds * 1000));
            if (!await confirmStep(`${row.name}의 차단 기간을 감경합니다.\n\n채널: ${channelConfirmation}\n원래 대상: ${prepared.descriptor.label}\n새 종료 예정: ${until} (지금부터 ${seconds / 3600}시간)\n사유: ${reason}\n\n기존 차단을 해제한 뒤 같은 대상에 다시 차단할까요?`, '기간 감경')) {
                setAppealStatus('기간 감경을 취소했습니다.', 'idle'); return;
            }
            const result = await appeal.actions.adjust(prepared, (pending) => {
                mutationStarted = true; appeal.pending = pending; renderAppealPending(); syncAppealControls();
            });
            appeal.pending = null;
            appeal.rows = appeal.rows.filter((candidate) => candidate.blockId !== row.blockId && candidate.blockId !== result.row.blockId);
            appeal.rows.push(result.row);
            setAppealStatus(`${row.name}의 기간 감경과 같은 원래 대상의 재차단을 확인했습니다.`, 'done');
        } catch (error) {
            if (mutationStarted) appeal.complete = false;
            setAppealStatus(`${mutationStarted ? '기간 조정 결과 확인 필요' : '기간 감경 준비 실패'} · ${error.message}`, 'warning');
        } finally { closeWork(); showStep(''); appeal.busy = false; appeal.activeRow = null; renderAppealRecords(); }
    }

    async function retryAppealAdjustment() {
        if (!appealToggle.enabled || appeal.running || appeal.busy || appeal.channelChanging || !appeal.pending) return;
        const prepared = appeal.pending;
        appeal.busy = true;
        appeal.activeRow = prepared.row;
        syncAppealControls();
        try {
            if (!await confirmStep(`${prepared.row.name}의 차단 상태를 차단 목록 첫 페이지에서 확인하고, 없으면 같은 ${prepared.descriptor.label}에 준비한 기간·사유로 다시 차단합니다.\n\n계속할까요?`, '확인하고 재차단')) return;
            const result = await appeal.actions.retry(prepared);
            appeal.pending = null;
            appeal.rows = appeal.rows.filter((candidate) => candidate.blockId !== prepared.row.blockId && candidate.blockId !== result.row.blockId);
            appeal.rows.push(result.row);
            appeal.complete = true;
            setAppealStatus('같은 원래 대상의 재차단 상태를 확인했습니다.', 'done');
        } catch (error) { setAppealStatus(`재차단 확인·재시도 실패 · ${error.message}`, 'warning'); }
        finally { closeWork(); showStep(''); appeal.busy = false; appeal.activeRow = null; renderAppealRecords(); }
    }

    function mountAppeal() {
        if (!appealToggle.enabled || appeal.channelChanging || $('#abh-appeal')) return;
        const head = $('.article-head');
        const title = head && $('.title-row', head);
        const author = head && $('.info-row .member-info > .user-info a[href], .info-row .member-info .user-info a[href]', head);
        if (!head || !title || !author) return;
        appeal.author = { name: cleanText(author), profileUrl: profileUrl(author.getAttribute('href'), location.href) };
        const style = document.createElement('style');
        style.id = 'aba-style';
        style.textContent = `
            #abh-appeal{--aba-ink:#0f172a;--aba-muted:#64748b;--aba-bg:#ffffff;--aba-soft:#f8fafc;--aba-line:#e2e8f0;--aba-accent:#4f46e5;--aba-accent-hover:#4338ca;--aba-accent-soft:#eef2ff;--aba-accent-border:#c7d2fe;color:var(--aba-ink);background:var(--aba-bg);border:1px solid var(--aba-line);border-radius:16px;padding:20px;margin:16px 0;box-shadow:0 4px 20px -4px rgba(15,23,42,.06);font:13px/1.6 "Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,"Segoe UI","Malgun Gothic",sans-serif;letter-spacing:-0.01em;color-scheme:light;-webkit-font-smoothing:antialiased}
            #abh-appeal *,#abh-appeal *::before,#abh-appeal *::after{box-sizing:border-box}#abh-appeal[hidden],#abh-appeal [hidden]{display:none!important}
            #abh-appeal a{color:var(--aba-accent);overflow-wrap:anywhere;text-decoration:none;font-weight:600}#abh-appeal a:hover{text-decoration:underline}
            #abh-appeal button,#abh-appeal select,#abh-appeal input,#abh-appeal textarea{font:inherit;line-height:1.5;margin:0;letter-spacing:inherit;color:var(--aba-ink);transition:all .15s ease}
            #abh-appeal button{border:1px solid var(--aba-line);border-radius:8px;background:var(--aba-soft);padding:7px 13px;cursor:pointer;font-weight:600;white-space:nowrap}
            #abh-appeal button:hover:not(:disabled){background:var(--aba-line)}
            #abh-appeal button:disabled{opacity:.45;cursor:not-allowed}#abh-appeal :focus-visible{outline:2px solid var(--aba-accent);outline-offset:2px}
            #abh-appeal .aba-header{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding-bottom:14px;border-bottom:1px solid var(--aba-line)}
            #abh-appeal .aba-title{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:750}
            #abh-appeal .aba-channel-pill{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--aba-accent-soft);border:1px solid var(--aba-accent-border);color:var(--aba-accent);font-size:11px;font-weight:700}
            #abh-appeal .aba-context{font-size:12px;color:var(--aba-muted);margin-top:4px;font-weight:500}
            #abh-appeal .aba-tools{display:flex;gap:6px}
            #abh-appeal .aba-status{border-radius:10px;border:1px solid var(--aba-line);background:var(--aba-soft);padding:9px 13px;margin:14px 0 0;color:var(--aba-muted);font-size:12px;font-weight:500;overflow-wrap:anywhere}
            #abh-appeal .aba-status[data-type=running]{color:var(--aba-accent);background:var(--aba-accent-soft);border-color:var(--aba-accent-border)}
            #abh-appeal .aba-status[data-type=done]{color:#047857;background:#ecfdf5;border-color:#a7f3d0}
            #abh-appeal .aba-status[data-type=warning],#abh-appeal .aba-preview[data-type=warning]{color:#b45309;background:#fffbeb;border-color:#fde68a}
            #abh-appeal .aba-record{background:var(--aba-soft);border:1px solid var(--aba-line);border-radius:12px;padding:16px;margin-top:12px;overflow-wrap:anywhere}
            #abh-appeal .aba-record-head{display:flex;justify-content:space-between;gap:12px;align-items:center;padding-bottom:10px;border-bottom:1px solid var(--aba-line)}
            #abh-appeal .aba-record-head strong{font-size:14px;font-weight:750}
            #abh-appeal .aba-badge{font-size:11px;font-weight:600;color:var(--aba-muted);background:var(--aba-bg);border:1px solid var(--aba-line);padding:2px 8px;border-radius:6px;font-variant-numeric:tabular-nums}
            #abh-appeal dl{margin:12px 0}#abh-appeal dl>div{display:grid;grid-template-columns:105px 1fr;gap:10px;margin:6px 0;align-items:baseline}
            #abh-appeal dt{color:var(--aba-muted);font-size:12px;font-weight:600}#abh-appeal dd{margin:0;white-space:pre-wrap;font-size:13px}
            #abh-appeal .aba-link-pill{display:inline-flex;align-items:center;gap:3px;background:var(--aba-accent-soft);border:1px solid var(--aba-accent-border);color:var(--aba-accent);border-radius:6px;padding:2px 8px;font-size:12px;font-weight:600;margin-right:4px}
            #abh-appeal .aba-link-pill:hover{text-decoration:none;background:#e0e7ff}
            #abh-appeal .aba-record-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:1px solid var(--aba-line)}
            #abh-appeal .aba-adjust,#abh-appeal .aba-apply{color:#fff;background:var(--aba-accent);border-color:var(--aba-accent);box-shadow:0 1px 4px rgba(79,70,229,.25)}
            #abh-appeal .aba-adjust:hover:not(:disabled),#abh-appeal .aba-apply:hover:not(:disabled){background:var(--aba-accent-hover);border-color:var(--aba-accent-hover)}
            #abh-appeal .aba-release{background:#fff1f2;border-color:#fecdd3;color:#e11d48}
            #abh-appeal .aba-release:hover:not(:disabled){background:#ffe4e6;border-color:#fda4af}
            #abh-appeal .aba-muted{font-size:11px;font-weight:400;color:var(--aba-muted)}
            #abh-appeal .aba-editor{background:var(--aba-bg);border:1px solid var(--aba-line);border-radius:10px;margin-top:14px;padding:14px}
            #abh-appeal .aba-editor label{display:block;font-size:12px;font-weight:650;margin:10px 0}
            #abh-appeal .aba-editor label:first-child{margin-top:0}
            #abh-appeal .aba-editor label>.aba-muted{margin-left:6px}
            #abh-appeal select,#abh-appeal input,#abh-appeal textarea{display:block;width:100%;border:1px solid var(--aba-line);border-radius:8px;padding:8px 10px;background:var(--aba-soft);margin-top:5px}
            #abh-appeal select:focus,#abh-appeal input:focus,#abh-appeal textarea:focus{background:var(--aba-bg);border-color:var(--aba-accent);outline:none;box-shadow:0 0 0 3px var(--aba-accent-soft)}
            #abh-appeal textarea{resize:vertical;min-height:72px}
            #abh-appeal .aba-custom{display:flex;gap:10px}#abh-appeal .aba-custom label{flex:1;min-width:0}
            #abh-appeal .aba-preview{font-size:12px;font-weight:600;color:var(--aba-accent);padding:7px 10px;border-radius:7px;background:var(--aba-accent-soft);border:1px solid var(--aba-accent-border);margin-top:8px}
            #abh-appeal .aba-editor-note{font-size:11px;color:var(--aba-muted);margin:8px 0 12px}
            #abh-appeal .aba-empty{padding:18px 6px 4px;color:var(--aba-muted);font-size:12px;text-align:center}
            #abh-appeal .aba-pending{border:1px solid #fde68a;background:#fffbeb;color:#92400e;border-radius:10px;padding:14px;margin:12px 0 0;font-size:12px}
            #abh-appeal .aba-pending p{margin:6px 0}
            #abh-appeal .aba-pending-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}
            #abh-appeal .aba-pending button{white-space:normal;background:#fff;border-color:#fcd34d;color:#92400e}
            @media(prefers-color-scheme:dark){
                #abh-appeal{--aba-ink:#f1f5f9;--aba-muted:#94a3b8;--aba-bg:#0f172a;--aba-soft:#1e293b;--aba-line:#334155;--aba-accent:#818cf8;--aba-accent-hover:#6366f1;--aba-accent-soft:rgba(99,102,241,.15);--aba-accent-border:rgba(129,140,248,.3);color-scheme:dark;box-shadow:0 4px 20px -4px rgba(0,0,0,.4)}
                #abh-appeal .aba-adjust,#abh-appeal .aba-apply{background:#6366f1;color:#fff;border-color:#6366f1}
                #abh-appeal .aba-adjust:hover:not(:disabled),#abh-appeal .aba-apply:hover:not(:disabled){background:#4f46e5;border-color:#4f46e5}
                #abh-appeal .aba-release{background:rgba(244,63,94,.14);border-color:rgba(251,113,133,.3);color:#fda4af}
                #abh-appeal .aba-release:hover:not(:disabled){background:rgba(244,63,94,.24)}
                #abh-appeal .aba-status[data-type=done]{color:#6ee7b7;background:rgba(16,185,129,.12);border-color:rgba(52,211,153,.3)}
                #abh-appeal .aba-status[data-type=warning],#abh-appeal .aba-preview[data-type=warning]{color:#fcd34d;background:rgba(245,158,11,.12);border-color:rgba(251,191,36,.3)}
                #abh-appeal .aba-pending{background:rgba(245,158,11,.12);border-color:rgba(251,191,36,.3);color:#fde68a}
                #abh-appeal .aba-pending button{background:#1e293b;border-color:rgba(251,191,36,.4);color:#fde68a}
            }
            @media(max-width:600px){#abh-appeal{padding:14px}#abh-appeal dl>div{grid-template-columns:82px 1fr;gap:6px}#abh-appeal .aba-record{padding:12px}#abh-appeal .aba-title{font-size:14px}}
        `;
        document.head.appendChild(style);
        const root = document.createElement('section');
        root.id = 'abh-appeal';
        root.setAttribute('aria-label', `${channelLabel} 작성자 차단 조회`);
        root.innerHTML = `<div class="aba-header"><div><div class="aba-title">작성자 차단 정보 <span class="aba-channel-pill" title="${esc(channel)}">${esc(channelLabel)}</span></div><div class="aba-context">${esc(appeal.author.name)} · 백그라운드 탭이 페이지를 넘기며 자동 조회합니다</div></div><div class="aba-tools"><button type="button" id="aba-refresh">다시 조회</button><button type="button" id="aba-stop" hidden>조회 중단</button></div></div><div id="aba-status" class="aba-status" role="status" aria-live="polite"></div><div id="aba-step" class="aba-pending" role="status" hidden></div><div id="aba-pending" class="aba-pending" hidden></div><div id="aba-results"></div>`;
        title.insertAdjacentElement('afterend', root);
        $('#aba-refresh').onclick = lookupAppeal;
        $('#aba-stop').onclick = () => { appeal.controller?.abort(); syncAppealControls(); };
        if (!appeal.author.profileUrl) {
            $('#aba-refresh').disabled = true;
            setAppealStatus('작성자의 고유 프로필 주소를 확인할 수 없어 자동 대조를 진행하지 않습니다.', 'warning');
            return;
        }
        appeal.actions = createAppealActions({
            channel, origin: location.origin, fetch: window.fetch.bind(window), DOMParser,
            scan: scanForAction, navigate: navigateMutation, sameUser,
            onStatus: (text) => setAppealStatus(text), now: () => Date.now(),
        });
        window.addEventListener('pagehide', () => appeal.controller?.abort());
        window.addEventListener('beforeunload', (event) => {
            if (!appeal.busy && !appeal.pending) return;
            event.preventDefault(); event.returnValue = '';
        });
        lookupAppeal();
    }

    function createAppealActions(deps) {
        'use strict';

        const { channel, origin, fetch: requestFetch, DOMParser: Parser, scan, navigate, sameUser } = deps;
        const now = deps.now || (() => Date.now());
        const onStatus = deps.onStatus || (() => {});
        const baseOrigin = new URL(origin).origin;
        const channelPath = `/b/${channel}`;
        const timeoutMs = 20000;
        const expiryTolerance = 180000;
        let mutating = false;

        function fail(message, stage) {
            const error = new Error(message);
            if (stage) error.stage = stage;
            return error;
        }

        function normalizeReason(value) {
            return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
        }

        function safeUrl(value, base = baseOrigin) {
            let url;
            try { url = new URL(value, base); } catch (_) { throw fail('주소를 확인할 수 없습니다.'); }
            if (url.origin !== baseOrigin || url.username || url.password) throw fail('다른 사이트의 요청은 처리할 수 없습니다.');
            return url;
        }

        function canonicalUrl(url) {
            const copy = new URL(url.href);
            copy.searchParams.sort();
            return copy.href;
        }

        function parseTarget(value) {
            let url;
            try { url = safeUrl(value); } catch (_) { return null; }
            if (!url.pathname.startsWith(`${channelPath}/`)) return null;
            const tail = url.pathname.slice(channelPath.length).replace(/\/$/, '');
            const audit = tail.match(/^\/audit(?:\/(\d+))?$/);
            if (audit) {
                const hash = url.hash.match(/^#audit-(\d+)$/);
                if (url.hash && !hash) throw fail('관리 기록 링크의 대상을 정확히 확인할 수 없습니다.');
                if (audit[1] && hash && audit[1] !== hash[1]) throw fail('관리 기록 링크에 서로 다른 기록 번호가 있습니다.');
                const id = audit[1] || hash?.[1];
                if (!id) throw fail('관리 기록 번호가 없는 항목은 기간을 조정할 수 없습니다.');
                return { kind: 'audit', id, auditId: id, key: `audit:${id}`, url: canonicalUrl(url), label: `관리 기록 #${id}` };
            }
            const article = tail.match(/^\/(\d+)(?:\/(\d+)|\/comment\/(\d+))?$/);
            if (article) {
                const articleId = article[1];
                const candidates = [article[2], article[3]].filter(Boolean);
                const hash = url.hash.match(/^#c_(\d+)$/);
                if (url.hash && !hash) throw fail('원문 링크의 댓글 대상을 정확히 확인할 수 없습니다.');
                if (hash) candidates.push(hash[1]);
                const commentKeys = new Set(['commentId', 'comment_id', 'comment', 'replyId', 'reply_id', 'reply']);
                for (const [key, value] of url.searchParams) {
                    if (commentKeys.has(key)) {
                        if (!/^\d+$/.test(value)) throw fail('댓글 번호가 올바르지 않습니다.');
                        candidates.push(value);
                    } else if (/comment|reply/i.test(key)) {
                        throw fail('지원하지 않는 댓글 링크 형식입니다. 원래 대상을 확인해 주세요.');
                    }
                }
                const comments = [...new Set(candidates)];
                if (comments.length > 1) throw fail('원문 링크에 서로 다른 댓글 번호가 있습니다.');
                const id = comments[0] || articleId;
                const kind = comments.length ? 'comment' : 'article';
                return {
                    kind, id, articleId, key: `${kind}:${id}`, url: canonicalUrl(url),
                    label: `${kind === 'comment' ? '댓글' : '게시물'} #${id}`,
                };
            }
            return null;
        }

        function describeTarget(row) {
            const targets = [];
            for (const link of row?.links || []) {
                const target = parseTarget(link.url);
                if (target) targets.push(target);
            }
            if (!targets.length) throw fail('원래 차단 대상 링크가 없어 기간을 조정할 수 없습니다.');
            const first = targets[0];
            if (targets.some((target) => target.key !== first.key || target.articleId !== first.articleId)) {
                throw fail('서로 다른 원문 링크가 여러 개라 차단 대상을 확정할 수 없습니다.');
            }
            return first;
        }

        function sameTarget(first, second, requireSameLink = false) {
            return first.kind === second.kind && first.id === second.id
                && first.articleId === second.articleId && (!requireSameLink || first.url === second.url);
        }

        function timestamp(value) {
            if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : NaN;
            if (typeof value !== 'string' || !value.trim()) return NaN;
            const number = Date.parse(value);
            return Number.isFinite(number) && number > 0 ? number : NaN;
        }

        function validSeconds(value) {
            const seconds = Number(value);
            if (!Number.isSafeInteger(seconds) || seconds < 300 || !Number.isFinite(now() + seconds * 1000)) {
                throw fail('차단 기간은 최소 5분(300초) 이상의 정수로 입력해 주세요.');
            }
            return seconds;
        }

        function requireReduction(row, seconds) {
            const expiry = now() + validSeconds(seconds) * 1000;
            if (!Number.isFinite(new Date(expiry).getTime())) throw fail('차단 종료일이 허용 범위를 벗어났습니다.');
            if (row.indefinite === true) return;
            const previousExpiry = timestamp(row.endAt);
            if (!Number.isFinite(previousExpiry)) throw fail('기존 종료 시각을 확인할 수 없어 기간을 조정할 수 없습니다.');
            if (expiry >= previousExpiry) throw fail('기존 차단 종료 시각보다 짧은 기간만 적용할 수 있습니다.');
        }

        async function freshRows(options) {
            const rows = await scan(options);
            if (!Array.isArray(rows)) throw fail('전체 차단 목록을 확인하지 못했습니다.');
            return rows;
        }

        function blockId(row) {
            const id = String(row?.blockId || '');
            if (!/^\d+$/.test(id) || !row.profileUrl) throw fail('차단 번호와 정확한 사용자 프로필이 필요합니다.');
            return id;
        }

        async function locateFresh(row, verifyTarget, receiveRows) {
            const id = blockId(row);
            const rows = await freshRows();
            const matches = rows.filter((candidate) => String(candidate.blockId) === id);
            if (matches.length !== 1 || !sameUser(matches[0].profileUrl, row.profileUrl)) {
                throw fail('해당 차단 항목이 사라졌거나 대상 사용자가 바뀌었습니다. 다시 조회해 주세요.');
            }
            const fresh = matches[0];
            if (verifyTarget && !sameTarget(describeTarget(row), describeTarget(fresh), true)) {
                throw fail('원래 차단 대상 링크가 바뀌었습니다. 다시 조회해 주세요.');
            }
            if (receiveRows) receiveRows(rows);
            return fresh;
        }

        function sameUserBlockIds(rows, row) {
            return rows.filter((candidate) => sameUser(candidate.profileUrl, row.profileUrl))
                .map((candidate) => String(candidate.blockId)).filter((id) => /^\d+$/.test(id));
        }

        function unblockUrl(row) {
            if (!row.unblockUrl) throw fail('현재 차단 항목에 해제 권한 또는 해제 링크가 없습니다.');
            const url = safeUrl(row.unblockUrl, row.sourceUrl || baseOrigin);
            if (url.pathname.replace(/\/$/, '') !== `${channelPath}/unblock/${blockId(row)}` || url.hash) {
                throw fail('해제 링크가 선택한 차단 항목과 일치하지 않습니다.');
            }
            return url;
        }

        async function request(url, options = {}, mutation = false) {
            if (mutation) { await navigate(url, options); return { response: null, text: '' }; }
            const controller = new AbortController();
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
            try {
                const response = await requestFetch(url, {
                    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
                    ...options, signal: controller.signal,
                });
                if (!response.ok) throw fail(`요청이 거부되었습니다 (HTTP ${response.status}).`);
                if (response.url) {
                    const final = safeUrl(response.url);
                    if (/^\/u\/login(?:\/|$)/.test(final.pathname)) throw fail('로그인이 필요합니다. 원래 페이지에서 로그인 상태를 확인해 주세요.');
                }
                const text = await response.text();
                if (/권한이 없습니다|잘못된 요청|오류가 발생|로그인(?:이|을)?\s*(?:필요|해주세요|해 주세요)/i.test(text.slice(0, 5000))) {
                    throw fail('서버가 요청을 거부했습니다. 권한과 로그인 상태를 확인해 주세요.');
                }
                return { response, text };
            } catch (error) {
                if (timedOut) throw fail('요청 시간이 초과되었습니다. 차단 목록을 확인한 뒤 다시 시도해 주세요.');
                throw error;
            } finally { clearTimeout(timer); }
        }

        async function readDocument(url) {
            const safe = safeUrl(url);
            safe.hash = '';
            const { text } = await request(safe.href);
            const document = new Parser().parseFromString(text, 'text/html');
            if (/just a moment|attention required|access denied/i.test(document.title || '')
                || document.querySelector('form[action*="/login"] input[type="password"], #challenge-form, #cf-challenge-running')) {
                throw fail('로그인·권한 또는 보안 확인이 필요합니다.');
            }
            return document;
        }

        function csrfInForm(form) {
            const values = [...form.querySelectorAll('input[name="_csrf"]')].map((input) => input.value).filter(Boolean);
            const unique = [...new Set(values)];
            if (unique.length !== 1) throw fail('원래 처리 폼의 보안 토큰을 확인할 수 없습니다.');
            return unique[0];
        }

        async function sourceCsrf(descriptor, row) {
            const document = await readDocument(descriptor.url);
            const wantedPath = `${channelPath}/block/${descriptor.kind}/${descriptor.id}`;
            const forms = [...document.querySelectorAll('form[action]')].filter((form) => {
                let action;
                try { action = safeUrl(form.getAttribute('action'), descriptor.url); } catch (_) { return false; }
                return action.pathname.replace(/\/$/, '') === wantedPath
                    && (form.getAttribute('method') || 'GET').toUpperCase() === 'POST';
            });
            if (forms.length !== 1) throw fail('원래 게시물·댓글의 정확한 차단 폼을 확인할 수 없습니다.');
            const owner = forms[0].closest('.member-info, .comment-item, .comment-wrapper, .comment');
            const ownerAnchor = owner?.querySelector('.user-info a[href^="/u/"], a[data-filter][href^="/u/"]');
            if (ownerAnchor && !sameUser(safeUrl(ownerAnchor.getAttribute('href'), descriptor.url).href, row.profileUrl)) {
                throw fail('원래 차단 폼의 작성자가 조회 대상과 다릅니다.');
            }
            return csrfInForm(forms[0]);
        }

        async function auditPost(descriptor, csrf, seconds, reason) {
            let document = null;
            let record = null;
            const candidates = [descriptor.url];
            const targeted = safeUrl(`${channelPath}/audit`);
            targeted.searchParams.set('before', String(BigInt(descriptor.id) + 1n));
            if (canonicalUrl(targeted) !== descriptor.url.split('#')[0]) candidates.push(targeted.href);
            let lastError;
            for (const url of candidates) {
                try {
                    document = await readDocument(url);
                    record = document.getElementById(`audit-${descriptor.id}`);
                    if (record) break;
                } catch (error) { lastError = error; }
            }
            if (!record) throw fail(`원래 관리 기록 #${descriptor.id}을 확인할 수 없습니다.${lastError ? ` ${lastError.message}` : ''}`);
            const checkboxes = [...record.querySelectorAll('input[type="checkbox"]')].filter((input) => {
                return !input.disabled && ['articleIds', 'commentIds', 'logIds'].includes(input.name) && /^\d+$/.test(input.value);
            });
            const choices = [...new Map(checkboxes.map((input) => [`${input.name}:${input.value}`, input])).values()];
            if (choices.length !== 1) throw fail('원래 관리 기록의 정확한 차단 대상 체크박스를 확인할 수 없습니다.');
            const checkbox = choices[0];
            if (checkbox.name === 'logIds' && checkbox.value !== descriptor.id) throw fail('관리 기록 번호와 처리 대상 번호가 다릅니다.');
            const form = checkbox.form || checkbox.closest('form');
            if (!form) throw fail('원래 관리 기록의 처리 폼을 확인할 수 없습니다.');
            const action = safeUrl(form.getAttribute('action') || '', descriptor.url);
            if (action.pathname.replace(/\/$/, '') !== `${channelPath}/batch`
                || (form.getAttribute('method') || 'GET').toUpperCase() !== 'POST') {
                throw fail('관리 기록의 처리 주소가 올바르지 않습니다.');
            }
            const token = csrf || csrfInForm(form);
            const body = new URLSearchParams({ _csrf: token, action: 'block', block: String(seconds), description: reason });
            body.set(checkbox.name, checkbox.value);
            return {
                descriptor: { ...descriptor, selection: { name: checkbox.name, value: checkbox.value } },
                post: { url: action.href, body },
            };
        }

        async function prepare(row, duration, proposedReason) {
            if (mutating) throw fail('다른 차단 처리가 진행 중입니다.');
            const seconds = validSeconds(duration);
            onStatus('기존 차단과 원래 처리 대상을 확인하고 있습니다.');
            let baselineBlockIds;
            const fresh = await locateFresh(row, true, (rows) => { baselineBlockIds = sameUserBlockIds(rows, row); });
            requireReduction(fresh, seconds);
            const releaseUrl = unblockUrl(fresh);
            let descriptor = describeTarget(fresh);
            const reason = normalizeReason(proposedReason) || normalizeReason(fresh.reason) || '사유 없음';
            let csrf = releaseUrl.searchParams.get('_csrf') || '';
            let post;
            if (descriptor.kind === 'audit') {
                const preparedAudit = await auditPost(descriptor, csrf, seconds, reason);
                descriptor = preparedAudit.descriptor;
                post = preparedAudit.post;
            } else {
                if (!csrf) csrf = await sourceCsrf(descriptor, fresh);
                post = {
                    url: safeUrl(`${channelPath}/block/${descriptor.kind}/${descriptor.id}`).href,
                    body: new URLSearchParams({ _csrf: csrf, until: String(seconds), description: reason }),
                };
            }
            requireReduction(fresh, seconds);
            return {
                row: fresh, seconds, reason, descriptor, post, baselineBlockIds,
                preparedAt: now(), expectedEndAt: now() + seconds * 1000, lastPostAt: null,
            };
        }

        function validatePrepared(prepared) {
            if (!prepared?.row || !prepared.descriptor || !prepared.post) throw fail('준비된 처리 정보가 없습니다. 다시 조회해 주세요.');
            const seconds = validSeconds(prepared.seconds);
            if (!Array.isArray(prepared.baselineBlockIds) || !prepared.baselineBlockIds.includes(String(prepared.row.blockId))) {
                throw fail('변경 전 차단 목록 정보가 없습니다. 다시 조회해 주세요.');
            }
            const descriptor = describeTarget(prepared.row);
            if (!sameTarget(descriptor, prepared.descriptor, true)) throw fail('준비된 원문 대상 정보가 달라졌습니다.');
            const url = safeUrl(prepared.post.url);
            const body = new URLSearchParams(prepared.post.body);
            const expectedPath = prepared.descriptor.kind === 'audit' ? `${channelPath}/batch`
                : `${channelPath}/block/${descriptor.kind}/${descriptor.id}`;
            if (url.pathname.replace(/\/$/, '') !== expectedPath || url.search || url.hash || !body.get('_csrf')) {
                throw fail('준비된 처리 주소 또는 보안 토큰이 올바르지 않습니다.');
            }
            const reason = normalizeReason(prepared.reason);
            if (!reason || normalizeReason(body.get('description')) !== reason) throw fail('준비된 차단 사유가 일치하지 않습니다.');
            const allowed = new Set(['_csrf', 'description']);
            if (descriptor.kind === 'audit') {
                const selection = prepared.descriptor.selection;
                if (!selection || !['articleIds', 'commentIds', 'logIds'].includes(selection.name) || !/^\d+$/.test(selection.value)
                    || (selection.name === 'logIds' && selection.value !== descriptor.id)) throw fail('원래 관리 기록의 처리 대상 정보가 없습니다.');
                if (body.get('action') !== 'block' || body.get('block') !== String(seconds)
                    || body.getAll(selection.name).length !== 1 || body.get(selection.name) !== selection.value) {
                    throw fail('준비된 관리 기록 처리 대상이 일치하지 않습니다.');
                }
                ['action', 'block', selection.name].forEach((key) => allowed.add(key));
            } else {
                if (body.get('until') !== String(seconds)) throw fail('준비된 차단 기간이 일치하지 않습니다.');
                allowed.add('until');
            }
            for (const key of body.keys()) if (!allowed.has(key) || body.getAll(key).length !== 1) throw fail('준비된 요청에 다른 처리 대상 또는 중복 필드가 포함되어 있습니다.');
            prepared.post.body = body;
            return prepared;
        }

        function matchesPreparedTarget(row, prepared) {
            let descriptor;
            try { descriptor = describeTarget(row); } catch (_) { return false; }
            if (sameTarget(descriptor, prepared.descriptor)) return true;
            const selection = prepared.descriptor.selection;
            return prepared.descriptor.kind === 'audit' && selection
                && ((selection.name === 'articleIds' && descriptor.kind === 'article')
                    || (selection.name === 'commentIds' && descriptor.kind === 'comment'))
                && descriptor.id === selection.value;
        }

        function appliedRow(rows, prepared) {
            const expected = Number(prepared.lastPostAt) > 0 ? prepared.lastPostAt + prepared.seconds * 1000 : Number(prepared.expectedEndAt);
            const baseline = new Set(prepared.baselineBlockIds.map(String));
            const matches = rows.filter((row) => /^\d+$/.test(String(row.blockId)) && !baseline.has(String(row.blockId))
                && sameUser(row.profileUrl, prepared.row.profileUrl) && matchesPreparedTarget(row, prepared)
                && normalizeReason(row.reason) === normalizeReason(prepared.reason)
                && Number.isFinite(timestamp(row.endAt)) && Number.isFinite(expected)
                && Math.abs(timestamp(row.endAt) - expected) <= expiryTolerance);
            if (matches.length > 1) throw fail('같은 대상의 변경 결과가 여러 개여서 적용 여부를 확정할 수 없습니다.', 'verify');
            return matches[0] || null;
        }

        async function sendPost(prepared) {
            requireReduction(prepared.row, prepared.seconds);
            prepared.lastPostAt = now();
            prepared.expectedEndAt = prepared.lastPostAt + prepared.seconds * 1000;
            await request(prepared.post.url, {
                method: 'POST', body: new URLSearchParams(prepared.post.body),
            }, true);
            // 사용자가 적용 버튼을 누른 시각을 기준으로 종료 시각을 대조한다.
            prepared.lastPostAt = now();
            prepared.expectedEndAt = prepared.lastPostAt + prepared.seconds * 1000;
        }

        async function verifyAdjustment(prepared) {
            onStatus('변경된 차단 정보를 확인하고 있습니다.');
            const rows = await freshRows();
            if (rows.some((row) => String(row.blockId) === String(prepared.row.blockId))) {
                throw fail('기존 차단 항목이 남아 있습니다. 변경 결과를 확인해 주세요.', 'verify');
            }
            const changed = appliedRow(rows, prepared);
            if (!changed) throw fail('원래 대상·사유·종료 시각이 일치하는 차단을 확인하지 못했습니다. 처리 결과를 확인해 주세요.', 'verify');
            return { row: changed, prepared };
        }

        async function exclusive(action) {
            if (mutating) throw fail('다른 차단 처리가 진행 중입니다.');
            mutating = true;
            try { return await action(); } finally { mutating = false; }
        }

        async function release(row) {
            return exclusive(async () => {
                onStatus('해제할 차단 항목을 다시 확인하고 있습니다.');
                const fresh = await locateFresh(row, false);
                const url = unblockUrl(fresh);
                onStatus('차단을 해제하고 있습니다.');
                await request(url.href, { method: 'GET' }, true);
                if ((await freshRows({ url: fresh.sourceUrl, single: true })).some((candidate) => String(candidate.blockId) === String(fresh.blockId))) {
                    throw fail('차단 항목이 아직 남아 있습니다. 해제 여부를 확인해 주세요.', 'verify');
                }
                return { row: fresh };
            });
        }

        async function adjust(value, onPending = () => {}) {
            return exclusive(async () => {
                const prepared = validatePrepared(value);
                prepared.row = await locateFresh(prepared.row, true, (rows) => {
                    prepared.baselineBlockIds = [...new Set([
                        ...prepared.baselineBlockIds, ...sameUserBlockIds(rows, prepared.row),
                    ])];
                });
                requireReduction(prepared.row, prepared.seconds);
                const url = unblockUrl(prepared.row);
                const token = url.searchParams.get('_csrf');
                if (token) prepared.post.body.set('_csrf', token);
                prepared.expectedEndAt = now() + prepared.seconds * 1000;
                prepared.lastPostAt = null;
                await onPending(prepared);
                requireReduction(prepared.row, prepared.seconds);
                let stage = 'release';
                try {
                    onStatus('기존 차단을 해제하고 같은 원문에 감경 기간을 적용하고 있습니다.');
                    await request(url.href, { method: 'GET' }, true);
                    stage = 'post';
                    await sendPost(prepared);
                    stage = 'verify';
                    return await verifyAdjustment(prepared);
                } catch (error) {
                    error.stage = error.stage || stage;
                    error.pending = true;
                    error.prepared = prepared;
                    throw error;
                }
            });
        }

        async function retry(value) {
            return exclusive(async () => {
                const prepared = validatePrepared(value);
                onStatus('같은 원문의 감경 처리 결과를 먼저 확인하고 있습니다.');
                const rows = await freshRows({ url: channelPath + '/blocked', single: true });
                if (rows.some((row) => String(row.blockId) === String(prepared.row.blockId))) {
                    throw fail('기존 차단이 남아 있어 재차단을 실행하지 않았습니다. 다시 조회해 주세요.');
                }
                const applied = appliedRow(rows, prepared);
                if (applied) return { row: applied, prepared };
                requireReduction(prepared.row, prepared.seconds);
                try {
                    onStatus('준비된 같은 원문에 감경 차단을 다시 적용하고 있습니다.');
                    await sendPost(prepared);
                    return await verifyAdjustment(prepared);
                } catch (error) {
                    error.pending = true;
                    error.prepared = prepared;
                    throw error;
                }
            });
        }

        return { prepare, release, adjust, retry, describeTarget };
    }
    // END_APPEAL_ACTION_ENGINE

    if (isAppealRoute) {
        mountAppealToggle();
        if (isAppeal && appealToggle.enabled) mountAppeal();
    } else mount();
})();