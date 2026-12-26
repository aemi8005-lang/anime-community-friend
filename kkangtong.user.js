// ==UserScript==
// @name         무한대챈 깡통계 판별기
// @namespace    https://github.com/aemi8005-lang/anime-community-friend
// @version      1.1
// @description  글 작성자가 무한대챈 깡통계 기준에 해당하는지 프로필 → 검색(닉네임·반고닉 번호 대조) 순서로 확인합니다.
// @homepageURL  https://github.com/aemi8005-lang/anime-community-friend
// @updateURL    https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/kkangtong.user.js
// @downloadURL  https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/kkangtong.user.js
// @match        https://arca.live/b/projectmugen*
// @match        https://arca.live/u/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_openInTab
// @grant        window.close
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ── 규정 기준과 동작 설정 ─────────────────────────────
    const CONFIG = {
        CHANNEL_ID: 'projectmugen',
        CHANNEL_NAME: '무한대 ANANTA',

        // 규정 1: 1달 내 글+댓글 5개 미만 또는 첫 글 작성 7일 미만이면 깡통계
        ACTIVITY_DAYS: 30,
        MIN_ACTIVITY: 5,
        MIN_FIRST_POST_DAYS: 7,
        // 규정 2: 반고닉이 검색으로 확인되지 않으면 챈로그(프로필 최근 활동)에 채널 이력 7개 이상 필요
        MIN_LOG: 7,
        LOG_INCLUDES_COMMENTS: true,   // false면 챈로그에서 글만 셈

        PROFILE_LIST_LIMIT: 15,        // 프로필에 보이는 최근 글·댓글의 최대 개수
        MAX_SEARCH_PAGES: 10,          // 검색 결과를 넘겨 볼 최대 페이지
        MAX_VERIFY: 30,                // 목록에 번호가 없을 때 직접 열어 대조할 글의 최대 개수
        VERIFY_DELAY_MS: 800,          // 글 하나를 확인한 뒤 쉬는 시간
        PAGE_DELAY_MS: 1000,           // 다음 화면을 열기 전 쉬는 시간
        PAGE_TIMEOUT_MS: 25000,        // 화면 하나를 기다리는 최대 시간
        CACHE_HOURS: 12,               // 판정 결과를 다시 쓰는 시간
    };
    const DAY = 24 * 60 * 60 * 1000;
    const PREFIX = 'kkt:';
    const ENABLED_KEY = PREFIX + 'enabled';
    const RESULT_PREFIX = PREFIX + 'result:v2:';
    const JOB_PREFIX = PREFIX + 'job:';
    const HASH = '#kkt=';
    const CHANNEL_PATH = `/b/${CONFIG.CHANNEL_ID}`;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

    // ── 작성자 식별 ───────────────────────────────────────
    // 고닉은 /u/@닉네임, 반고닉은 /u/@닉네임/번호. 이 둘을 합친 값이 같을 때만 같은 사람으로 본다.
    function parseUser(href) {
        try {
            const url = new URL(href, location.origin);
            const match = url.pathname.match(/^\/u\/@([^/]+)(?:\/(\d+))?\/?$/);
            if (url.origin !== location.origin || !match) return null;
            const nick = decodeURIComponent(match[1]).normalize('NFC');
            const number = match[2] || '';
            return { nick, number, kind: number ? 'semi' : 'fixed', key: number ? `${nick}#${number}` : nick, url: url.origin + url.pathname };
        } catch (_) { return null; }
    }

    // 검색 목록의 작성자는 고닉이 data-filter="닉", 반고닉이 data-filter="닉#번호"이고 아이콘도 다르다.
    function rowKind(row) {
        const icon = $('.user-icon', row);
        if (icon?.classList.contains('user-fixed')) return 'fixed';
        if (icon?.classList.contains('bi-person-fill')) return 'semi';
        return 'other';
    }

    function timeOf(root) {
        const value = Date.parse($('time[datetime]', root)?.getAttribute('datetime') || '');
        return Number.isFinite(value) ? value : null;
    }

    function articleId(href) {
        try {
            const url = new URL(href, location.origin);
            return (url.pathname.match(new RegExp(`^${CHANNEL_PATH}/(\\d+)`)) || [])[1] || '';
        } catch (_) { return ''; }
    }

    // ── 화면 읽기 ─────────────────────────────────────────
    function readProfile() {
        const code = $('.error-code');
        if (code) return { error: `프로필을 볼 수 없습니다 (${code.textContent.trim()})` };
        const headers = $$('h5');
        const section = (title) => {
            const header = headers.find((node) => node.textContent.includes(title));
            if (!header) return null;
            const items = [];
            for (let node = header.nextElementSibling; node && node.tagName !== 'H5'; node = node.nextElementSibling) {
                if (node.classList.contains('user-recent')) items.push(node);
            }
            return items.map((item) => {
                const paths = $$('a[href]', item).map((a) => { try { return new URL(a.getAttribute('href'), location.origin).pathname; } catch (_) { return ''; } });
                const boards = paths.map((path) => (path.match(/^\/b\/([^/]+)/) || [])[1]).filter(Boolean);
                const label = $('.col-title span', item)?.textContent.trim() || '';
                const mine = boards.includes(CONFIG.CHANNEL_ID) || label === `${CONFIG.CHANNEL_NAME} 채널`;
                const restricted = item.textContent.includes('(권한 없음)');
                return {
                    mine, at: timeOf(item),
                    id: $$('a[href]', item).map((a) => articleId(a.getAttribute('href'))).find(Boolean) || '',
                    unknown: !mine && !boards.length && !label && !restricted,
                };
            });
        };
        const posts = section('최근 작성글');
        const comments = section('최근 작성 댓글');
        if (!posts) return { error: '프로필 내용을 읽지 못했습니다' };
        return { posts, comments: comments || [], commentsMissing: !comments };
    }

    function readSearch() {
        const params = new URLSearchParams(location.search);
        if ($('.error-code') || !$('form select[name="target"]')) return { error: '검색 결과를 읽지 못했습니다' };
        const rows = $$('a.vrow[href]:not(.notice)').map((row) => {
            const filter = ($('.user-info [data-filter]', row)?.getAttribute('data-filter') || '').normalize('NFC');
            const kind = rowKind(row);
            const numbered = kind === 'semi' ? filter.match(/^(.*)#(\d+)$/s) : null;
            return {
                id: articleId(row.getAttribute('href')),
                nick: numbered ? numbered[1] : filter,
                number: numbered ? numbered[2] : '',
                kind, at: timeOf(row),
            };
        }).filter((row) => row.id);
        const page = Number(params.get('p')) || 1;
        const hasNext = $$('.pagination a[href]').some((a) => Number(new URL(a.getAttribute('href'), location.href).searchParams.get('p')) === page + 1);
        return { rows, page, hasNext };
    }

    // ── 작업 탭: 글 화면이 시키는 주소만 차례로 열고 읽은 내용을 돌려준다 ──
    async function runWorker(id) {
        const requestKey = `${JOB_PREFIX}${id}:request`;
        const request = GM_getValue(requestKey, null);
        if (!request) return;
        const data = location.pathname.startsWith('/u/') ? readProfile() : readSearch();
        GM_setValue(`${JOB_PREFIX}${id}:response`, { seq: request.seq, data });
        const limit = Date.now() + 90000;
        while (Date.now() < limit) {
            await sleep(300);
            const next = GM_getValue(requestKey, null);
            if (!next) break;
            if (next.seq !== request.seq) { location.href = next.url + HASH + id; return; }
            // 번호를 대조하는 동안에는 글 화면이 살아 있다는 표시를 보고 계속 기다린다.
            if (Date.now() - next.alive > 60000) break;
        }
        window.close();
    }

    function createBrowser() {
        const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const requestKey = `${JOB_PREFIX}${id}:request`;
        const responseKey = `${JOB_PREFIX}${id}:response`;
        let tab = null;
        let closed = false;
        let request = null;
        const touch = () => { if (request) GM_setValue(requestKey, { ...request, alive: Date.now() }); };
        return {
            touch,
            async open(url, signal) {
                request = { seq: (request?.seq || 0) + 1, url };
                touch();
                if (!tab || closed) {
                    closed = false;
                    tab = GM_openInTab(url + HASH + id, { active: false, insert: true, setParent: true });
                    tab.onclose = () => { closed = true; };
                }
                const limit = Date.now() + CONFIG.PAGE_TIMEOUT_MS;
                while (Date.now() < limit) {
                    if (signal.aborted) throw new Error('중단했습니다');
                    const wasClosed = closed;
                    const response = GM_getValue(responseKey, null);
                    if (response?.seq === request.seq) return response.data;
                    if (wasClosed) return { error: '확인용 탭이 닫혔습니다' };
                    await sleep(250);
                }
                // 로그인 화면 등에서 멈춘 탭은 닫고, 다음 단계는 새 탭으로 시작한다.
                try { tab.close(); } catch (_) { /* 이미 닫힘 */ }
                closed = true;
                return { error: '화면이 열리지 않았습니다. 로그인 상태를 확인해 주세요' };
            },
            close() {
                GM_deleteValue(requestKey);
                GM_deleteValue(responseKey);
                try { tab?.close(); } catch (_) { /* 이미 닫힘 */ }
            },
        };
    }

    // 목록에 번호가 없는 반고닉 글은 글 화면의 작성자 링크로 비교한다.
    async function fetchArticleAuthor(id) {
        const response = await fetch(`${CHANNEL_PATH}/${id}`, { credentials: 'same-origin' });
        if (!response.ok) return { blocked: response.status === 403 || response.status === 429 };
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        const user = parseUser($('.article-head .info-row .user-info a[href]', doc)?.getAttribute('href') || '');
        return user ? { key: user.key } : {};
    }

    // ── 판정 ──────────────────────────────────────────────
    async function inspect(user, current, report, signal) {
        const now = Date.now();
        const recentLimit = now - CONFIG.ACTIVITY_DAYS * DAY;
        const oldLimit = now - CONFIG.MIN_FIRST_POST_DAYS * DAY;
        const mine = new Map();               // 본인 글로 확인된 것만: 글 번호 → 작성 시각
        if (current.id && current.at) mine.set(current.id, current.at);
        const summary = { at: now, steps: [] };
        const step = (index, text, state) => { summary.steps[index] = { text, state }; report(summary); };
        const recentPosts = () => [...mine.values()].filter((at) => at >= recentLimit).length;
        const firstPost = () => (mine.size ? Math.min(...mine.values()) : null);
        let comments = 0;
        const enoughActivity = () => recentPosts() + comments >= CONFIG.MIN_ACTIVITY;
        const oldEnough = () => firstPost() !== null && firstPost() <= oldLimit;
        const satisfied = () => enoughActivity() && oldEnough();
        const finish = (verdict, reasons) => {
            summary.steps[1] ||= { text: '프로필만으로 확인되어 생략', state: 'skip' };
            summary.steps[2] ||= { text: user.kind === 'fixed' ? '고닉은 닉네임이 고유해 생략' : '글을 따로 열어 대조할 필요 없음', state: 'skip' };
            return Object.assign(summary, { verdict, reasons, posts: recentPosts(), comments, firstPost: firstPost() });
        };
        const activityText = () => `최근 ${CONFIG.ACTIVITY_DAYS}일 활동 ${recentPosts() + comments}개 (글 ${recentPosts()}, 댓글 ${comments})`;

        const browser = createBrowser();
        try {
            // 1단계: 프로필(챈로그)
            step(0, '프로필을 읽는 중', 'run');
            const profile = await browser.open(user.url, signal);
            let log = null;
            let commentsKnown = false;
            if (profile.error) step(0, profile.error, 'warn');
            else {
                const channelPosts = profile.posts.filter((item) => item.mine);
                const channelComments = profile.comments.filter((item) => item.mine);
                channelPosts.forEach((item) => { if (item.id && item.at) mine.set(item.id, item.at); });
                comments = channelComments.filter((item) => item.at >= recentLimit).length;
                log = channelPosts.length + (CONFIG.LOG_INCLUDES_COMMENTS ? channelComments.length : 0);
                // 목록이 꽉 찼는데 전부 최근 것이면 더 있는 댓글이 가려졌을 수 있다.
                const times = profile.comments.map((item) => item.at).filter(Boolean);
                commentsKnown = !profile.commentsMissing && !profile.comments.some((item) => item.unknown || !item.at)
                    && (profile.comments.length < CONFIG.PROFILE_LIST_LIMIT || Math.min(...times) < recentLimit);
                step(0, `챈로그 무한대 이력: 글 ${channelPosts.length}개, 댓글 ${channelComments.length}개`, 'ok');
            }
            if (satisfied()) return finish('pass', [activityText(), '첫 글 7일 이상 경과']);

            // 2단계: 닉네임 검색 + 다른 닉네임·고닉/반고닉·다른 번호 제외, 3단계: 목록에 번호가 없는 글만 직접 대조
            const count = { total: 0, otherNick: 0, otherKind: 0, same: 0, otherNumber: 0, noNumber: 0, verified: 0, rejected: 0, checked: 0, unknown: 0 };
            const unresolved = [];
            let exhausted = false;      // 검색 결과를 끝까지 봤는지
            let recentCovered = false;  // 최근 30일 구간을 모두 봤는지
            let limited = false;        // 한도·차단 때문에 다 확인하지 못했는지
            let blocked = 0;
            let searchError = '';
            let decided = false;        // 더 넘겨 봐도 판정이 바뀌지 않는지
            const showSearch = (state) => {
                const excluded = [['다른 닉네임', count.otherNick], ['고닉/반고닉 다름', count.otherKind], ['같은 닉네임 다른 번호', count.otherNumber]]
                    .filter(([, n]) => n).map(([label, n]) => `${label} ${n}`).join(', ');
                step(1, `검색 ${count.total}건 중 본인 글 ${count.same - count.noNumber}건`
                    + (count.noNumber ? `, 번호 없는 같은 닉네임 ${count.noNumber}건` : '') + (excluded ? ` (제외: ${excluded})` : ''), state);
            };
            const showVerify = (state) => {
                step(2, `번호 없는 글 중 #${user.number} 본인 ${count.verified}건 확인, 다른 사람 ${count.rejected}건 제외`
                    + (count.unknown ? `, 확인 못 한 글 ${count.unknown}건` : ''), state);
            };

            for (let page = 1; page <= CONFIG.MAX_SEARCH_PAGES; page++) {
                if (page === 1) step(1, '닉네임을 검색하는 중', 'run');
                await sleep(CONFIG.PAGE_DELAY_MS);
                const query = new URLSearchParams({ target: 'nickname', keyword: user.nick, p: String(page) });
                const result = await browser.open(`${location.origin}${CHANNEL_PATH}?${query}`, signal);
                if (result.error) { searchError = result.error; break; }
                count.total += result.rows.length;
                const same = result.rows.filter((row) => {
                    if (row.nick !== user.nick) { count.otherNick++; return false; }
                    if (row.kind !== user.kind) { count.otherKind++; return false; }
                    if (row.number && row.number !== user.number) { count.otherNumber++; return false; }
                    if (user.kind === 'semi' && !row.number) count.noNumber++;
                    return true;
                });
                count.same += same.length;
                showSearch('run');
                for (const row of same) {
                    if (satisfied()) break;
                    if (mine.has(row.id)) { if (user.kind === 'semi' && !row.number) count.verified++; continue; }
                    if (user.kind === 'fixed' || row.number) { if (row.at) mine.set(row.id, row.at); continue; }
                    // 판정에 필요한 글만 대조한다: 부족한 활동은 최근 글, 첫 글 날짜는 7일 지난 글.
                    const useful = row.at && ((!enoughActivity() && row.at >= recentLimit) || (!oldEnough() && row.at <= oldLimit));
                    if (!useful) { unresolved.push(row); continue; }
                    if (count.checked >= CONFIG.MAX_VERIFY || blocked >= 2) { limited = true; break; }
                    if (signal.aborted) throw new Error('중단했습니다');
                    showVerify('run');
                    browser.touch();
                    count.checked++;
                    const author = await fetchArticleAuthor(row.id).catch(() => ({}));
                    blocked = author.blocked ? blocked + 1 : 0;
                    if (author.key === user.key) { mine.set(row.id, row.at); count.verified++; }
                    else if (author.key) count.rejected++;
                    else { count.unknown++; unresolved.push(row); }
                    showVerify('run');
                    await sleep(CONFIG.VERIFY_DELAY_MS);
                }
                exhausted = !result.hasNext;
                const last = result.rows.at(-1)?.at;
                recentCovered ||= exhausted || (!!last && last < recentLimit);
                // 30일 구간을 다 봤는데 활동이 모자라면 그 전 글을 더 찾아도 활동 수는 늘지 않는다.
                decided = recentCovered && !enoughActivity() && !unresolved.length && (oldEnough() || commentsKnown);
                if (satisfied() || limited || exhausted || decided) break;
            }
            if (!satisfied() && !exhausted && !decided && !searchError) limited = true;
            showSearch(searchError ? 'warn' : 'ok');
            if (searchError) step(1, `검색 확인 실패: ${searchError}`, 'warn');
            if (count.noNumber) showVerify(limited || count.unknown ? 'warn' : 'ok');

            if (satisfied()) return finish('pass', [activityText(), '첫 글 7일 이상 경과']);

            // 반고닉이 검색으로 확정되지 않으면 규정 2를 적용한다.
            const searchUnusable = !!searchError || limited || count.unknown > 0 || count.same === 0;
            if (user.kind === 'semi' && searchUnusable) {
                if (log === null) return finish('check', ['검색과 챈로그를 모두 확인하지 못했습니다']);
                const text = `검색으로 확정 불가 → 챈로그 무한대 이력 ${log}개 (기준 ${CONFIG.MIN_LOG}개 이상)`;
                return finish(log >= CONFIG.MIN_LOG ? 'pass' : 'fail', [text]);
            }
            if (searchUnusable) return finish('check', [searchError ? '검색 결과를 확인하지 못했습니다' : '검색 결과로 본인 글을 확정하지 못했습니다', activityText()]);

            const fails = [];
            const checks = [];
            // 남은 글이 7일 지난 글이면 첫 글 날짜를 확정할 수 없다.
            if (!oldEnough()) {
                if (firstPost() === null) checks.push('무한대챈에 쓴 글을 찾지 못했습니다');
                else if (!exhausted || unresolved.some((row) => !row.at || row.at <= oldLimit)) checks.push('첫 글 날짜를 확정하지 못했습니다');
                else fails.push(`첫 글 작성 ${Math.floor((now - firstPost()) / DAY)}일째 (기준 ${CONFIG.MIN_FIRST_POST_DAYS}일 이상)`);
            }
            if (!enoughActivity()) {
                if (commentsKnown && recentCovered) fails.push(`${activityText()} (기준 ${CONFIG.MIN_ACTIVITY}개 이상)`);
                else checks.push(`${activityText()}, 댓글이 더 있을 수 있어 확정할 수 없습니다`);
            }
            return fails.length ? finish('fail', [...fails, ...checks]) : finish('check', checks);
        } finally { browser.close(); }
    }

    // ── 글 화면 ───────────────────────────────────────────
    const STEP_NAMES = ['프로필', '검색', '번호 대조'];
    const VERDICTS = {
        pass: ['기준 통과', '#047857', '#ecfdf5'],
        fail: ['깡통계 기준 해당', '#be123c', '#fff1f2'],
        check: ['직접 확인 필요', '#b45309', '#fffbeb'],
        run: ['확인 중', '#4338ca', '#eef2ff'],
        idle: ['대기', '#475569', '#f1f5f9'],
    };

    function mountPanel(user, current) {
        const sidebar = $('aside.sidebar.right-sidebar');
        if (!sidebar || $('#kkt')) return;
        const style = document.createElement('style');
        style.textContent = `
            #kkt{margin-bottom:12px;padding:12px;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#0f172a;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
            #kkt button{padding:4px 9px;border:1px solid #cbd5e1;border-radius:7px;background:#f8fafc;color:#0f172a;font-size:12px;cursor:pointer}
            #kkt .kkt-top{display:flex;justify-content:space-between;gap:6px;margin-bottom:8px}
            #kkt .kkt-verdict{padding:7px 10px;border-radius:7px;font-weight:700}
            #kkt ul{margin:8px 0 0;padding-left:18px}#kkt ol{margin:8px 0 0;padding:8px 0 0 20px;border-top:1px solid #e2e8f0;color:#475569;font-size:12px}
            #kkt li[data-state=warn]{color:#b45309}#kkt li[data-state=skip]{color:#94a3b8}
            #kkt .kkt-links{margin-top:8px;font-size:12px;color:#64748b}#kkt .kkt-links a{color:#4338ca;margin-right:8px}`;
        document.head.appendChild(style);
        const root = document.createElement('div');
        root.id = 'kkt';
        root.className = 'sidebar-item';
        root.innerHTML = '<div class="kkt-top"><button type="button" class="kkt-toggle"></button><button type="button" class="kkt-run"></button></div><div class="kkt-verdict" role="status"></div><ul></ul><ol></ol><div class="kkt-links"></div>';
        sidebar.prepend(root);

        const resultKey = RESULT_PREFIX + user.key;
        const toggle = $('.kkt-toggle', root);
        const run = $('.kkt-run', root);
        let controller = null;

        function render(result, state) {
            const [label, color, background] = VERDICTS[state];
            const verdict = $('.kkt-verdict', root);
            verdict.textContent = `${user.key} · ${label}`;
            verdict.style.color = color;
            verdict.style.background = background;
            const fill = (selector, items) => $(selector, root).replaceChildren(...items.map(([text, itemState]) => {
                const li = document.createElement('li');
                li.textContent = text;
                li.dataset.state = itemState || '';
                return li;
            }));
            fill('ul', (result?.reasons || []).map((text) => [text]));
            fill('ol', (result?.steps || []).map((item, index) => [`${STEP_NAMES[index]}: ${item.text}`, item.state]));
            const links = $('.kkt-links', root);
            links.replaceChildren();
            for (const [text, href] of [['프로필', user.url], ['검색 결과', `${CHANNEL_PATH}?${new URLSearchParams({ target: 'nickname', keyword: user.nick })}`]]) {
                const a = document.createElement('a');
                a.textContent = text; a.href = href; a.target = '_blank'; a.rel = 'noopener';
                links.appendChild(a);
            }
            if (result?.verdict) links.append(new Date(result.at).toLocaleString('ko-KR') + ' 확인');
            run.textContent = controller ? '중단' : result?.verdict ? '다시 확인' : '확인하기';
        }

        async function start() {
            if (controller) { controller.abort(); return; }
            controller = new AbortController();
            const own = controller;
            let last = null;
            render(null, 'run');
            try {
                const result = await inspect(user, current, (summary) => { last = summary; render(summary, 'run'); }, own.signal);
                controller = null;
                if (result.verdict !== 'check') GM_setValue(resultKey, result);
                render(result, result.verdict);
            } catch (error) {
                controller = null;
                render({ steps: last?.steps, reasons: [error.message] }, own.signal.aborted ? 'idle' : 'check');
            }
        }

        function auto() {
            if (!GM_getValue(ENABLED_KEY, true) || controller) return;
            const saved = GM_getValue(resultKey, null);
            if (saved && Date.now() - saved.at < CONFIG.CACHE_HOURS * 60 * 60 * 1000) { render(saved, saved.verdict); return; }
            if (document.hidden) { document.addEventListener('visibilitychange', auto, { once: true }); return; }
            start();
        }

        const showToggle = () => { toggle.textContent = `깡통계 판별 ${GM_getValue(ENABLED_KEY, true) ? 'ON' : 'OFF'}`; };
        toggle.onclick = () => {
            const enabled = !GM_getValue(ENABLED_KEY, true);
            GM_setValue(ENABLED_KEY, enabled);
            showToggle();
            if (enabled) auto(); else controller?.abort();
        };
        run.onclick = start;
        window.addEventListener('pagehide', () => controller?.abort());
        showToggle();
        render(null, 'idle');
        auto();
    }

    // 하루 넘게 남은 작업 기록과 기한이 지난 결과를 지운다.
    function cleanUp() {
        for (const key of GM_listValues()) {
            const value = GM_getValue(key, null);
            const expiredResult = key.startsWith(PREFIX + 'result:') && !(key.startsWith(RESULT_PREFIX) && value?.at > Date.now() - CONFIG.CACHE_HOURS * 60 * 60 * 1000);
            const oldJob = key.startsWith(JOB_PREFIX) && key.endsWith(':request') && !(value?.alive > Date.now() - DAY);
            if (oldJob) GM_deleteValue(key.replace(/:request$/, ':response'));
            if (expiredResult || oldJob) GM_deleteValue(key);
        }
    }

    const jobId = (location.hash.match(/^#kkt=([a-z0-9]+)$/) || [])[1];
    if (jobId) { runWorker(jobId); return; }

    const currentId = articleId(location.href);
    const user = currentId && parseUser($('.article-head .info-row .user-info a[href]')?.getAttribute('href') || '');
    if (!user) return;
    cleanUp();
    mountPanel(user, { id: currentId, at: timeOf($('.article-head')) });
})();
