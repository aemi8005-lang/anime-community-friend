// ==UserScript==
// @name         무한대챈 깡계 감지 사이드바
// @namespace    http://kemomimi.com/
// @author       원본: kemomimi, 수정: 웅나나
// @version      3.2
// @description  프로필 fetch 403 대응: 직접 연 프로필 화면에서 분석하고 글 화면에 결과 표시
// @homepageURL  https://github.com/aemi8005-lang/anime-community-friend
// @updateURL    https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/projectmugen.user.js
// @downloadURL  https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/projectmugen.user.js
// @match        https://arca.live/b/*
// @match        https://arca.live/u/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// ==/UserScript==

(function () {
    'use strict';

    // ────────────────────────────────
    // 설정
    // ────────────────────────────────
    const CONFIG = {
        CHANNEL_ID: "projectmugen",   // 주소용: https://arca.live/b/CHANNEL_ID
        CHANNEL_NAME: "무한대 ANANTA", // 표시용: 실제 채널명
        RECENT_DAYS: 30,                 // 최근 활동 집계 기준(일)
        MIN_TOTAL_POSTS: 15,             // 이 값 미만이면 깡계 의심
        MIN_CHANNEL_POSTS: 3,            // 이 채널 글이 이 값 미만이면 깡계 의심
        STORAGE_KEY: "detectKkang",
        CACHE_PREFIX: "profile:",        // 분석 결과 저장 키 접두사
        CACHE_DAYS: 1,                   // 이 일수가 지난 분석 결과는 삭제
        UNAVAILABLE_CACHE_MS: 10 * 60 * 1000, // 프로필이 404였던 결과를 유지하는 시간
        RETRY_DELAY_MS: 1500,            // 404일 때 한 번 더 확인하기 전 대기 시간
        ANALYZE_TIMEOUT_MS: 20000,       // 분석 결과를 기다리는 최대 시간

        // 자동 분석 (false면 분석하기 버튼을 눌렀을 때만 분석)
        AUTO_ANALYZE: true,
        AUTO_INTERVAL_MS: 5000,          // 자동 분석 사이의 최소 간격 (모든 탭 공통)
        AUTO_PAUSE_MS: 10 * 60 * 1000,   // 분석에 실패하면 자동 분석을 쉬는 시간
        AUTO_NEXT_KEY: "autoNextAt",     // 다음 자동 분석이 가능한 시각 저장 키

        // 호감 채널 키워드 목록 (채널명에 포함되는 문자열, 빈 문자열은 무시)
        HOGAM_CHANNELS: [""].filter(name => name.trim() !== ""),

        // 활동 히트맵 기반 계정 연식 추정
        ENABLE_HEATMAP_ANALYSIS: true,
        HEATMAP_INACTIVE_CLASSES: ['pattern-0'],
        HEATMAP_NEW_ACCOUNT_DAYS: 30,     // 최초 활동이 이 일수 이내면 "최근 생성 추정" 표시
    };
    const RECENT_MS = CONFIG.RECENT_DAYS * 24 * 60 * 60 * 1000;

    // ────────────────────────────────
    // 진입 조건 체크
    // ────────────────────────────────
    const isProfilePage = location.pathname.startsWith('/u/@');
    const isArticlePage = location.pathname.startsWith(`/b/${CONFIG.CHANNEL_ID}/`);
    if (!isProfilePage && !isArticlePage) return;

    // 글 화면에서만 존재 (작성자 링크)
    const firstLink = isArticlePage
        ? document.querySelector('.article-head .info-row .user-info a')
        : null;
    if (isArticlePage && !firstLink) return;

    const sidebar = document.querySelector('aside.sidebar.right-sidebar');
    if (!sidebar) return;

    const targetURL = isProfilePage ? location.href : firstLink.href;
    const profilePath = getProfilePath(targetURL);
    if (!profilePath.startsWith('/u/@')) return;
    const nickname = profilePath.slice('/u/@'.length);
    const cacheKey = CONFIG.CACHE_PREFIX + profilePath;

    // 인코딩 차이와 끝 슬래시를 없애 글 화면과 프로필 화면이 같은 키를 쓰게 함
    function getProfilePath(url) {
        const path = new URL(url, location.href).pathname.replace(/\/+$/, '');
        try {
            return decodeURIComponent(path);
        } catch (e) {
            return path;
        }
    }

    // ────────────────────────────────
    // UI 생성
    // ────────────────────────────────
    function createToggleButton() {
        const button = document.createElement('button');
        button.style.cursor = 'pointer';
        button.style.backgroundColor = 'transparent';
        button.style.border = 'none';
        button.style.marginBottom = '8px';

        let enabled = GM_getValue(CONFIG.STORAGE_KEY, false);

        const render = () => {
            button.textContent = enabled ? '  깡계감지 ON' : '  깡계감지 OFF';
            button.title = enabled ? "깡계 표시 끄기" : "깡계 표시 켜기";
        };
        render();

        button.addEventListener('click', () => {
            enabled = !enabled;
            GM_setValue(CONFIG.STORAGE_KEY, enabled);
            render();
            setTimeout(() => location.reload(), 500);
        });

        return { button, isEnabled: () => enabled };
    }

    function buildContainer(button) {
        const container = document.createElement('div');
        container.className = 'sidebar-item';
        container.style.marginBottom = '10px';
        container.appendChild(button);

        const resultDiv = document.createElement('div');
        resultDiv.style.fontSize = '14px';
        resultDiv.style.marginTop = '4px';
        container.appendChild(resultDiv);

        return { container, resultDiv };
    }

    function appendLink(parent, text, href) {
        const link = document.createElement('a');
        link.href = href;
        link.textContent = text;
        link.target = '_blank';
        link.style.display = 'block';
        link.style.marginTop = '6px';
        link.style.fontSize = '13px';
        link.style.color = '#007bff';
        link.style.textDecoration = 'underline';
        parent.appendChild(link);
        return link;
    }

    function appendSearchLink(parent) {
        // 닉네임 뒤 식별번호 제거 (예: "분탕#12312", "분탕/12312" -> "분탕")
        const cleanNickname = nickname.split(/[#/]/)[0].trim();
        appendLink(
            parent,
            `  ${cleanNickname} 검색하기`,
            `https://arca.live/b/${CONFIG.CHANNEL_ID}?target=nickname&keyword=${encodeURIComponent(cleanNickname)}`
        );
    }

    function styleAuthor(styles) {
        if (!firstLink) return;
        firstLink.style.fontSize = '';
        firstLink.style.fontWeight = '';
        firstLink.style.color = '';
        firstLink.style.textDecoration = '';
        Object.assign(firstLink.style, styles);
    }

    function formatDateFromDaysAgo(daysAgo) {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    // 두 시각 사이의 "며칠 전"을 시간/분/초 영향 없이 로컬 달력 날짜 기준 차이로 계산
    function daysAgoByCalendarDate(now, past) {
        const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfPast = new Date(past.getFullYear(), past.getMonth(), past.getDate());
        const diffDays = Math.round((startOfNow - startOfPast) / (24 * 60 * 60 * 1000));
        return Math.max(0, diffDays);
    }

    // 정확한 타임스탬프(Date 객체)가 있을 때는 일수 역산 없이 그 날짜를 그대로 포맷.
    function formatExactDate(date) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    // ────────────────────────────────
    // 계정 나이 판정
    // ────────────────────────────────
    function determineAccountAge(stats) {
        const { earliestActivityDate, daysSinceEarliestActivity, heatmap } = stats;
        const NEW_DAYS = CONFIG.HEATMAP_NEW_ACCOUNT_DAYS;

        const listDays = earliestActivityDate !== null ? daysSinceEarliestActivity : null;
        const heatmapDays = (heatmap && heatmap.hasAnyActivity && heatmap.daysSinceFirstActive != null)
            ? heatmap.daysSinceFirstActive
            : null;

        const hasList = listDays !== null;
        const hasHeatmap = heatmapDays !== null;

        if (!hasList && !hasHeatmap) {
            if (!heatmap || heatmap.heatmapMissing) return { isNew: false };
            return { isNew: true, daysAgo: 0, basis: '' };
        }

        const lowerBoundDays = Math.max(
            hasList ? listDays : -Infinity,
            hasHeatmap ? heatmapDays : -Infinity
        );

        if (lowerBoundDays > NEW_DAYS) return { isNew: false };

        const useExactDate = hasList && listDays === lowerBoundDays;

        return {
            isNew: true,
            daysAgo: lowerBoundDays,
            basis: '',
            exactDate: useExactDate ? earliestActivityDate : undefined,
        };
    }

    // 호감 채널 감지 렌더링
    function formatHogamSection(hogamCounts) {
        let hogamInfo = "";
        Object.entries(hogamCounts).forEach(([name, count]) => {
            if (count > 0) hogamInfo += `<div>${name} 채널: ${count}개</div>`;
        });

        if (hogamInfo.trim() === "") return "";

        return `<hr><div style="color: #ff0000; font-weight: bold; margin-top: 3px;">${hogamInfo}</div>`;
    }

    function formatAccountAgeLine(age) {
        if (!age.isNew) return "";
        return `<hr>` +
               `<span style="color: red; font-weight: bold;">⚠ 최근 30일내에 생성된 계정임</span><br><br>` +
               `<span style="color: black;">확인된 최초 활동 : ${age.daysAgo}일 전(${age.dateStr})</span>`;
    }

    // record: 프로필 화면에서 저장한 분석 결과
    function renderRecord(resultDiv, record) {
        resultDiv.style.color = '';

        if (record.unavailable) {
            // 404만으로는 계정 상태를 알 수 없으므로 단정하지 않는다.
            resultDiv.textContent = '활동을 확인할 수 없습니다. (프로필 페이지 404 응답)';
            resultDiv.style.color = 'gray';
            styleAuthor({});
        } else {
            const { postCount, channelPostCount, commentCount, isKkang, hogamCounts, age } = record;

            const statusText = isKkang
                ? `<span style="color: red; font-weight: bold;">  깡계 가능성 높음</span>`
                : `<span style="color: green; font-weight: bold;">  정상 계정</span>`;
            const summaryLine =
                `최근 작성글: ${postCount} / ${CONFIG.CHANNEL_NAME.slice(0, 4)}: ${channelPostCount} / 댓글: ${commentCount}`;
            const body = `${statusText}<br>${summaryLine}${formatHogamSection(hogamCounts)}${formatAccountAgeLine(age)}`;

            resultDiv.innerHTML = isKkang
                ? `<div style="color: red; font-weight: bold;">${body}</div>`
                : body;

            styleAuthor(isKkang ? { fontSize: '15px', fontWeight: 'bold', color: 'red' } : {});

            // 깡계 의심이거나 30일 내 신규 계정이면 검색 링크 생성 (OR 조건)
            if (isKkang || age.isNew) appendSearchLink(resultDiv);
        }

        if (isArticlePage) appendAnalyzeLink(resultDiv, '  다시 분석하기');
    }

    function renderNotAnalyzed(resultDiv, message = '아직 분석하지 않은 계정입니다.') {
        resultDiv.textContent = message;
        resultDiv.style.color = 'gray';
        appendAnalyzeLink(resultDiv, '  분석하기');
    }

    function appendAnalyzeLink(resultDiv, text) {
        const link = appendLink(resultDiv, text, targetURL);
        link.addEventListener('click', event => {
            // Ctrl/Shift 클릭 등은 브라우저 기본 동작 유지
            if (event.ctrlKey || event.shiftKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            startAnalysis(resultDiv);
        });
    }

    // 사용자가 누른 경우에만 프로필을 백그라운드 탭으로 열고, 결과가 저장되면 그 탭을 닫음
    let pending = null;

    function startAnalysis(resultDiv) {
        resultDiv.textContent = '분석 중...';
        resultDiv.style.color = 'gray';
        styleAuthor({});

        const job = {};
        pending = job;
        job.tab = GM_openInTab(targetURL, { active: false, insert: true, setParent: true });
        job.tab.onclose = () => {
            if (pending !== job) return;
            finishAnalysis();
            renderNotAnalyzed(resultDiv, '분석이 끝나기 전에 탭이 닫혔습니다.');
        };
        // 실패하면 원인을 볼 수 있도록 탭은 닫지 않음
        job.timer = setTimeout(() => {
            if (pending !== job) return;
            finishAnalysis();
            GM_setValue(CONFIG.AUTO_NEXT_KEY, Date.now() + CONFIG.AUTO_PAUSE_MS);
            renderNotAnalyzed(resultDiv, '분석하지 못했습니다. 열린 프로필 탭을 확인해 주세요.');
        }, CONFIG.ANALYZE_TIMEOUT_MS);
    }

    // 저장된 결과가 없는 작성자만, 글 탭이 화면에 보일 때 자동 분석
    function scheduleAutoAnalysis(resultDiv) {
        if (document.visibilityState !== 'visible') {
            document.addEventListener('visibilitychange', () => scheduleAutoAnalysis(resultDiv), { once: true });
            return;
        }
        if (pending || GM_getValue(cacheKey, null)) return;

        const wait = GM_getValue(CONFIG.AUTO_NEXT_KEY, 0) - Date.now();
        if (wait > CONFIG.AUTO_INTERVAL_MS) return; // 실패 후 쉬는 중: 버튼으로만 분석
        if (wait > 0) {
            setTimeout(() => scheduleAutoAnalysis(resultDiv), wait);
            return;
        }

        GM_setValue(CONFIG.AUTO_NEXT_KEY, Date.now() + CONFIG.AUTO_INTERVAL_MS);
        startAnalysis(resultDiv);
    }

    function finishAnalysis() {
        const job = pending;
        pending = null;
        if (job) clearTimeout(job.timer);
        return job;
    }

    // ────────────────────────────────
    // 프로필 페이지 파싱
    // ────────────────────────────────
    // 사이드바나 글 제목의 문구를 오인하지 않도록 오류 화면 영역만 검사
    function isUnavailableProfilePage(doc) {
        const code = doc.querySelector('.error-code');
        if (!code || !/\b404\b/.test(code.textContent)) return false;
        const page = code.closest('.error-page') || doc.querySelector('article');
        return !!page && page.textContent.includes('없는 계정');
    }

    // 오류 화면 등을 "글 0개 = 깡계"로 오판하지 않기 위한 확인
    function isReadableProfile(doc) {
        return !!doc.querySelector('.user-header') &&
            (!!doc.querySelector('.user-activites .block-part') ||
             Array.from(doc.querySelectorAll('h5')).some(h5 => h5.textContent.includes('최근 작성')));
    }

    function findSectionItems(doc, headerKeyword) {
        const header = Array.from(doc.querySelectorAll('h5'))
            .find(h5 => h5.textContent.includes(headerKeyword));
        if (!header) return [];

        const items = [];
        let el = header.nextElementSibling;
        while (el && el.tagName !== 'H5') {
            if (el.classList.contains('user-recent')) items.push(el);
            el = el.nextElementSibling;
        }
        return items;
    }

    function collectAllUserRecentDatesInDoc(doc) {
        const dates = [];
        const items = doc.querySelectorAll('.user-recent');
        for (const el of items) {
            const dateElem = el.querySelector('time');
            if (!dateElem) continue;
            const d = new Date(dateElem.getAttribute('datetime'));
            if (!isNaN(d.getTime())) dates.push(d);
        }
        return dates;
    }

    function findEarliestKnownActivityDate(doc) {
        const allDates = collectAllUserRecentDatesInDoc(doc);
        if (allDates.length === 0) return null;
        return new Date(Math.min(...allDates.map(d => d.getTime())));
    }

    // 히트맵 보정 기준: 오늘 활동은 히트맵에 아직 없을 수 있어 제외
    function findLatestCalibratableActivityDate(doc, now) {
        const allDates = collectAllUserRecentDatesInDoc(doc);
        const notToday = allDates.filter(d => daysAgoByCalendarDate(now, d) >= 1);
        if (notToday.length === 0) return null;
        return new Date(Math.max(...notToday.map(d => d.getTime())));
    }

    function isWithinRecentWindow(el, now) {
        const dateElem = el.querySelector('time');
        if (!dateElem) return false;
        const itemDate = new Date(dateElem.getAttribute('datetime'));
        return now - itemDate <= RECENT_MS;
    }

    function collectPostStats(doc, now) {
        let postCount = 0;
        let channelPostCount = 0;

        const hogamCounts = {};
        CONFIG.HOGAM_CHANNELS.forEach(name => hogamCounts[name] = 0);

        const items = findSectionItems(doc, '최근 작성글');
        for (const el of items) {
            const titleElem = el.querySelector('.col-title');
            if (!titleElem || !titleElem.textContent.trim()) continue;
            if (!isWithinRecentWindow(el, now)) continue;

            const channelSpan = el.querySelector('.col-title span');
            const channelText = channelSpan?.textContent.trim() || '';

            postCount++;
            if (channelText === `${CONFIG.CHANNEL_NAME} 채널`) channelPostCount++;

            CONFIG.HOGAM_CHANNELS.forEach(name => {
                if (channelText.includes(name)) {
                    hogamCounts[name]++;
                }
            });
        }

        return { postCount, channelPostCount, hogamCounts };
    }

    function collectCommentStats(doc, now) {
        let commentCount = 0;
        const items = findSectionItems(doc, '최근 작성 댓글');
        for (const el of items) {
            if (isWithinRecentWindow(el, now)) commentCount++;
        }
        return commentCount;
    }

    function analyzeActivityHeatmap(doc) {
        const heatmap = doc.querySelector('.user-activites');
        if (!heatmap) return { heatmapMissing: true };

        const cells = Array.from(heatmap.querySelectorAll('.block-part'));
        if (cells.length === 0) return { heatmapMissing: true };

        const isActive = (cell) =>
            !CONFIG.HEATMAP_INACTIVE_CLASSES.some(cls => cell.classList.contains(cls));

        const totalCells = cells.length;
        const firstActiveIdx = cells.findIndex(isActive);
        let lastActiveIdx = -1;
        for (let i = totalCells - 1; i >= 0; i--) {
            if (isActive(cells[i])) { lastActiveIdx = i; break; }
        }

        if (firstActiveIdx === -1) {
            return {
                hasAnyActivity: false,
                activeCellCount: 0,
                firstActiveIdx: null,
                lastActiveIdx: null,
                totalCells,
                coversFullWindow: false,
            };
        }

        const activeCellCount = cells.filter(isActive).length;

        return {
            hasAnyActivity: true,
            activeCellCount,
            firstActiveIdx,
            lastActiveIdx,
            totalCells,
            coversFullWindow: firstActiveIdx === 0,
        };
    }

    function calibrateHeatmapDays(rawHeatmap, doc, now) {
        if (!rawHeatmap || !rawHeatmap.hasAnyActivity) return rawHeatmap;

        const anchorDate = findLatestCalibratableActivityDate(doc, now);

        if (anchorDate) {
            const anchorDaysAgo = daysAgoByCalendarDate(now, anchorDate);
            const offset = anchorDaysAgo + rawHeatmap.lastActiveIdx;
            return {
                ...rawHeatmap,
                daysSinceFirstActive: offset - rawHeatmap.firstActiveIdx,
                daysSinceLastActive: offset - rawHeatmap.lastActiveIdx,
                calibrated: true,
            };
        }

        return {
            ...rawHeatmap,
            daysSinceFirstActive: rawHeatmap.totalCells - rawHeatmap.firstActiveIdx,
            daysSinceLastActive: rawHeatmap.totalCells - rawHeatmap.lastActiveIdx,
            calibrated: false,
        };
    }

    function analyzeProfile(doc) {
        const now = new Date();
        const { postCount, channelPostCount, hogamCounts } = collectPostStats(doc, now);
        const commentCount = collectCommentStats(doc, now);

        const isKkang =
            postCount < CONFIG.MIN_TOTAL_POSTS ||
            channelPostCount < CONFIG.MIN_CHANNEL_POSTS;

        const rawHeatmap = CONFIG.ENABLE_HEATMAP_ANALYSIS
            ? analyzeActivityHeatmap(doc)
            : null;
        const heatmap = calibrateHeatmapDays(rawHeatmap, doc, now);

        const earliestActivityDate = findEarliestKnownActivityDate(doc);
        const daysSinceEarliestActivity = earliestActivityDate
            ? daysAgoByCalendarDate(now, earliestActivityDate)
            : null;

        return {
            postCount,
            channelPostCount,
            commentCount,
            isKkang,
            hogamCounts,
            heatmap,
            earliestActivityDate,
            daysSinceEarliestActivity,
        };
    }

    // ────────────────────────────────
    // 분석 결과 저장
    // ────────────────────────────────
    function buildRecord(doc) {
        if (isUnavailableProfilePage(doc)) return { savedAt: Date.now(), unavailable: true };
        if (!isReadableProfile(doc)) return null;

        const stats = analyzeProfile(doc);
        const result = determineAccountAge(stats);
        const age = { isNew: result.isNew };
        if (result.isNew) {
            age.daysAgo = result.daysAgo;
            age.dateStr = result.exactDate
                ? formatExactDate(result.exactDate)
                : formatDateFromDaysAgo(result.daysAgo);
        }

        return {
            savedAt: Date.now(),
            postCount: stats.postCount,
            channelPostCount: stats.channelPostCount,
            commentCount: stats.commentCount,
            isKkang: stats.isKkang,
            hogamCounts: stats.hogamCounts,
            age,
        };
    }

    function pruneOldRecords() {
        const limit = Date.now() - CONFIG.CACHE_DAYS * 24 * 60 * 60 * 1000;
        GM_listValues()
            .filter(key => key.startsWith(CONFIG.CACHE_PREFIX))
            .forEach(key => {
                const record = GM_getValue(key, null);
                // 3.1 이하가 남긴 삭제 판정(deleted)은 오판일 수 있어 버린다.
                const expired = !record || record.deleted || record.savedAt < limit
                    || (record.unavailable && record.savedAt < Date.now() - CONFIG.UNAVAILABLE_CACHE_MS);
                if (expired) GM_deleteValue(key);
            });
    }

    // ────────────────────────────────
    // 메인 실행
    // ────────────────────────────────
    const { button, isEnabled } = createToggleButton();
    const { container, resultDiv } = buildContainer(button);
    sidebar.prepend(container);

    if (!isEnabled()) {
        resultDiv.textContent = "깡계 감지 OFF";
        resultDiv.style.color = 'gray';
        return;
    }

    pruneOldRecords();

    if (isProfilePage) {
        const record = buildRecord(document);
        if (!record) {
            resultDiv.textContent = "프로필을 읽을 수 없어 판정하지 않았습니다.";
            resultDiv.style.color = 'gray';
            return;
        }
        // 일시적인 404일 수 있으므로 한 번 새로고침해 같은 결과일 때만 저장
        const retryKey = 'kkang-retry:' + profilePath;
        if (record.unavailable && !sessionStorage.getItem(retryKey)) {
            sessionStorage.setItem(retryKey, '1');
            resultDiv.textContent = '프로필을 다시 확인하는 중...';
            setTimeout(() => location.reload(), CONFIG.RETRY_DELAY_MS);
            return;
        }
        sessionStorage.removeItem(retryKey);
        GM_setValue(cacheKey, record);
        renderRecord(resultDiv, record);
        return;
    }

    const saved = GM_getValue(cacheKey, null);
    if (saved) renderRecord(resultDiv, saved);
    else renderNotAnalyzed(resultDiv);

    // 다른 탭에서 프로필을 열면 새로고침 없이 결과 갱신
    GM_addValueChangeListener(cacheKey, (key, oldValue, newValue) => {
        if (!newValue) return;
        renderRecord(resultDiv, newValue);
        const job = finishAnalysis();
        if (job) job.tab.close();
    });

    if (!saved && CONFIG.AUTO_ANALYZE) scheduleAutoAnalysis(resultDiv);
})();
