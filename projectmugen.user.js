// ==UserScript==
// @name         무한대챈 깡계 감지 사이드바
// @namespace    http://kemomimi.com/
// @author       원본: kemomimi, 수정: 웅나나
// @version      3.0
// @description  글 작성자의 최근 활동을 확인해 깡계 가능성을 표시합니다.
// @homepageURL  https://github.com/aemi8005-lang/anime-community-friend
// @updateURL    https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/projectmugen.user.js
// @downloadURL  https://raw.githubusercontent.com/aemi8005-lang/anime-community-friend/main/projectmugen.user.js
// @match        https://arca.live/b/*
// @match        https://arca.live/u/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        window.close
// @noframes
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
        CACHE_KEY: "profileResults",      // 확인한 작성자 결과(브라우저에만 저장)
        CACHE_HOURS: 24,                 // 확인 결과를 다시 쓰는 시간
        MISSING_CACHE_HOURS: 1,          // "프로필 없음" 결과를 다시 쓰는 시간
        PROFILE_HASH: "#kkang-check-projectmugen",

        // 호감 채널 키워드 목록 (채널명에 포함되는 문자열)
        HOGAM_CHANNELS: ["게이격리소", "퍼리", "사회", "케모노", "세탁", "툴리우스"],

        // 활동 히트맵 기반 계정 연식 추정
        ENABLE_HEATMAP_ANALYSIS: true,
        HEATMAP_INACTIVE_CLASSES: ['pattern-0', 'pattern-5'],
        HEATMAP_NEW_ACCOUNT_DAYS: 30,     // 최초 활동이 이 일수 이내면 "최근 생성 추정" 표시
    };
    const RECENT_MS = CONFIG.RECENT_DAYS * 24 * 60 * 60 * 1000;

    // ────────────────────────────────
    // 진입 조건 체크
    // ────────────────────────────────
    const isProfilePage = location.pathname.startsWith('/u/');
    if (!isProfilePage && !location.href.includes(`/b/${CONFIG.CHANNEL_ID}/`)) return;

    const firstLink = document.querySelector('.article-head .info-row .user-info a');
    if (!isProfilePage && !firstLink) return;

    const sidebar = document.querySelector('aside.sidebar.right-sidebar');
    if (!isProfilePage && !sidebar) return;

    const nickname = firstLink ? firstLink.textContent.trim() : '';
    const targetURL = firstLink ? firstLink.href : '';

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

    // 404만으로는 삭제·닉네임 변경·일시 오류를 구분할 수 없으므로 삭제라고 단정하지 않는다.
    function showMissingProfile(resultDiv) {
        resultDiv.textContent = '프로필을 찾을 수 없습니다. (삭제, 닉네임 변경 등) 삭제된 계정이라고 단정할 수 없습니다.';
        resultDiv.style.color = 'gray';
    }

    function appendSearchLink(container) {
        // #태그 제거한 순수 닉네임 추출 (예: "분탕#12312" -> "분탕")
        const cleanNickname = nickname.split('#')[0].trim();

        const searchLink = document.createElement('a');
        searchLink.href = `https://arca.live/b/${CONFIG.CHANNEL_ID}?target=nickname&keyword=${encodeURIComponent(cleanNickname)}`;
        searchLink.textContent = `  ${cleanNickname} 검색하기`;
        searchLink.target = '_blank';
        searchLink.style.display = 'block';
        searchLink.style.marginTop = '6px';
        searchLink.style.fontSize = '13px';
        searchLink.style.color = '#007bff';
        searchLink.style.textDecoration = 'underline';
        container.appendChild(searchLink);
    }

    function highlightAuthorAsSuspicious() {
        firstLink.style.fontSize = '15px';
        firstLink.style.fontWeight = 'bold';
        firstLink.style.color = 'red';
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

    function formatAccountAgeLine(stats) {
        const result = determineAccountAge(stats);
        if (!result.isNew) return "";

        const dateStr = result.exactDate
            ? formatExactDate(result.exactDate)
            : formatDateFromDaysAgo(result.daysAgo);

        return `<hr>` +
               `<span style="color: red; font-weight: bold;">⚠ 최근 30일내에 생성된 계정임</span><br><br>` +
               `<span style="color: black;">확인된 최초 활동 : ${result.daysAgo}일 전(${dateStr}) ${result.basis}</span>`;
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

    function renderResult(resultDiv, container, stats) {
        const { postCount, channelPostCount, commentCount, isKkang, hogamCounts } = stats;
        const ageResult = determineAccountAge(stats);
        const isNewAccount = ageResult.isNew;

        const statusText = isKkang
            ? `<span style="color: red; font-weight: bold;">  깡계 가능성 높음</span>`
            : `<span style="color: green; font-weight: bold;">  정상 계정</span>`;

        const summaryLine =
            `최근 작성글: ${postCount} / ${CONFIG.CHANNEL_NAME.slice(0, 4)}: ${channelPostCount} / 댓글: ${commentCount}`;

        const hogamSection = formatHogamSection(hogamCounts);
        const ageSection = formatAccountAgeLine(stats);

        resultDiv.innerHTML = isKkang
            ? `<div style="color: red; font-weight: bold;">${statusText}<br>${summaryLine}${hogamSection}${ageSection}</div>`
            : `${statusText}<br>${summaryLine}${hogamSection}${ageSection}`;

        if (isKkang) {
            highlightAuthorAsSuspicious();
        }

        // 깡계 의심이거나 30일 내 신규 계정이면 검색 링크 생성 (OR 조건)
        if (isKkang || isNewAccount) {
            appendSearchLink(container);
        }
    }

    // ────────────────────────────────
    // 프로필 페이지 파싱
    // ────────────────────────────────
    // 오류 코드가 404이고 안내 문구도 계정이 없다는 내용일 때만 인정한다.
    function isMissingProfilePage(doc) {
        const code = doc.querySelector('.error-code');
        if (!code || !/\b404\b/.test(code.textContent)) return false;
        const page = code.closest('.error-page') || doc.querySelector('article');
        return !!page && page.textContent.includes('없는 계정');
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
    // 메인 실행
    // ────────────────────────────────
    // 아카라이브가 /u/ 프로필에 대한 스크립트 요청(fetch)을 403으로 거절하므로 자동 조회는 하지 않는다.
    // 사용자가 버튼으로 프로필을 직접 열면, 열린 페이지를 읽어 결과를 GM 저장소로 글 페이지에 넘긴다.
    if (isProfilePage) {
        runOnProfilePage();
        return;
    }

    const { button, isEnabled } = createToggleButton();
    const { container, resultDiv } = buildContainer(button);
    sidebar.prepend(container);

    if (!isEnabled()) {
        resultDiv.textContent = "깡계 감지 OFF";
        resultDiv.style.color = 'gray';
        return;
    }

    const openButton = document.createElement('button');
    openButton.style.cssText = 'margin-top:6px;padding:3px 8px;font-size:13px;cursor:pointer;';
    const extraDiv = document.createElement('div');
    const profileKey = profileKeyOf(targetURL);

    openButton.addEventListener('click', () => {
        window.open(targetURL.split('#')[0] + CONFIG.PROFILE_HASH, '_blank');
    });
    container.appendChild(openButton);
    container.appendChild(extraDiv);

    const showEntry = (entry) => {
        extraDiv.textContent = '';
        resultDiv.style.color = '';
        // 이전 결과로 바뀐 작성자 표시를 되돌린다.
        ['color', 'fontSize', 'fontWeight', 'textDecoration'].forEach((name) => { firstLink.style[name] = ''; });
        if (!entry) {
            resultDiv.textContent = '아직 확인하지 않은 작성자입니다.';
            resultDiv.style.color = 'gray';
            openButton.textContent = '프로필 열어 확인';
            return;
        }
        openButton.textContent = '다시 확인';
        if (entry.missing) {
            showMissingProfile(resultDiv);
            return;
        }
        renderResult(resultDiv, extraDiv, reviveStats(entry.stats));
        const time = document.createElement('div');
        time.style.cssText = 'font-size:12px;color:gray;margin-top:4px;';
        time.textContent = `조회 시점: ${new Date(entry.at).toLocaleString('ko-KR')}`;
        extraDiv.appendChild(time);
    };

    showEntry(readCache()[profileKey]);
    GM_addValueChangeListener(CONFIG.CACHE_KEY, (_key, oldValue, newValue) => {
        const before = (oldValue || {})[profileKey];
        const after = (newValue || {})[profileKey];
        if (after && (!before || before.at !== after.at)) showEntry(after);
    });

    function profileKeyOf(url) {
        const path = new URL(url, location.origin).pathname.replace(/\/+$/, '');
        try { return decodeURIComponent(path); } catch (e) { return path; }
    }

    function readCache() {
        const cache = GM_getValue(CONFIG.CACHE_KEY, {}) || {};
        // 이전 버전이 남긴 삭제 판정(deleted)은 오판일 수 있어 버린다.
        const isFresh = (v) => v && !v.deleted
            && v.at > Date.now() - (v.missing ? CONFIG.MISSING_CACHE_HOURS : CONFIG.CACHE_HOURS) * 60 * 60 * 1000;
        return Object.fromEntries(Object.entries(cache).filter(([, v]) => isFresh(v)));
    }

    function reviveStats(stats) {
        return {
            ...stats,
            earliestActivityDate: stats.earliestActivityDate ? new Date(stats.earliestActivityDate) : null,
        };
    }

    function runOnProfilePage() {
        if (!GM_getValue(CONFIG.STORAGE_KEY, false)) return;
        if (!location.pathname.startsWith('/u/@')) return;

        const openedByButton = location.hash === CONFIG.PROFILE_HASH;
        const retryKey = 'kkang-missing:' + location.pathname;
        const hasProfile = Array.from(document.querySelectorAll('h5'))
            .some(h5 => h5.textContent.includes('최근 작성글'));

        let entry;
        if (hasProfile) {
            sessionStorage.removeItem(retryKey);
            const stats = analyzeProfile(document);
            entry = {
                at: Date.now(),
                stats: {
                    ...stats,
                    earliestActivityDate: stats.earliestActivityDate ? stats.earliestActivityDate.toISOString() : null,
                },
            };
        } else if (openedByButton && isMissingProfilePage(document)) {
            // 일시적인 404일 수 있으므로 한 번 새로고침해 같은 결과일 때만 기록한다.
            if (!sessionStorage.getItem(retryKey)) {
                sessionStorage.setItem(retryKey, '1');
                setTimeout(() => location.reload(), 1500);
                return;
            }
            sessionStorage.removeItem(retryKey);
            entry = { at: Date.now(), missing: true };
        } else {
            return; // 403·점검·사람 확인 화면 등은 판정하지 않는다
        }

        const cache = readCache();
        cache[profileKeyOf(location.href)] = entry;
        const newest = Object.entries(cache).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
        GM_setValue(CONFIG.CACHE_KEY, Object.fromEntries(newest));

        // 버튼으로 연 탭만 닫는다. 직접 들어온 프로필은 그대로 둔다.
        if (openedByButton) setTimeout(() => window.close(), 300);
    }
})();
