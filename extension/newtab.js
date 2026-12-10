// 全局国际化函数，支持占位符
function t(key, substitutions) {
    if (!key || !globalThis.chrome?.i18n?.getMessage) {
        return key;
    }

    try {
        if (substitutions === undefined || substitutions === null) {
            return chrome.i18n.getMessage(key) || key;
        }

        const normalizedSubs = Array.isArray(substitutions)
            ? substitutions
            : String(substitutions);

        return chrome.i18n.getMessage(key, normalizedSubs) || key;
    } catch (error) {
        console.error('i18n 获取失败:', key, error);
        return key;
    }
}

const PINNED_STORAGE_KEY = 'marklauncher_pinned_bookmarks';
// 60 张卡片在当前 1–5 列布局中都能排满整行。
const CARDS_PER_GRID = 60;
const isLegacyBookmarkId = entry => /^\d+$/.test(entry);
const legacyRootTypes = { '1': 'bookmarks-bar', '2': 'other' };
const bookmarkRootType = node => node.folderType ?? legacyRootTypes[node.id];
class MarkLauncher {
    constructor() {
        this.bookmarksBarData = { folders: [], bookmarks: [] };
        this.otherBookmarksData = { folders: [], bookmarks: [] };
        this.currentPrimaryTab = 'bookmarks_bar'; // 'bookmarks_bar' or 'other_bookmarks'
        this.currentFolderId = null;
        this.searchTerm = '';
        this.searchMode = 'bookmark'; // 'bookmark' or 'web'

        // 设置相关
        this.settings = {
            theme: 'system'
        };

        // 置顶功能相关
        this.pinnedBookmarks = []; // 存储置顶书签的URL列表
        this.faviconColors = new Map();
        this.faviconContext = null;
        this.sectionElements = new Map();
        this.contextMenuTarget = null; // 右键菜单的目标书签项
        this.scrollAnimationFrame = null; // 记录当前滚动动画帧编号
        this.groupAnimation = null;

        this.themeMediaQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

        if (!globalThis.chrome?.bookmarks) {
            this.showError(t('chrome_api_error'));
            this.showLoading(false);
            return;
        }

        this.init();
    }

    // 初始化国际化文本
    initI18n() {
        document.documentElement.lang = chrome.i18n.getUILanguage();
        for (const element of document.querySelectorAll('[data-i18n]')) {
            element.textContent = t(element.dataset.i18n);
        }
        for (const element of document.querySelectorAll('[data-i18n-title]')) {
            element.title = t(element.dataset.i18nTitle);
        }
        document.getElementById('appVersion').textContent = t('app_version', chrome.runtime.getManifest().version);
    }

    async init() {
        try {
            // 初始化国际化文本
            this.initI18n();

            // 初始化时隐藏空状态
            document.getElementById('emptyState').classList.add('hidden');

            this.showLoading(true);
            await this.loadSettings(); // 加载设置
            this.initTheme();
            this.watchBookmarkChanges();
            await this.loadBookmarks();
            await this.loadPinnedBookmarks();
            this.bindEvents();
            this.render();

            // 初始化搜索栏提示词和按钮
            this.updateSearchPlaceholder();
            this.updateSearchModeUI();
        } catch (error) {
            console.error('初始化失败:', error);
            this.showError(t('load_bookmarks_failed') + ': ' + error.message);
        } finally {
            this.showLoading(false);
        }
    }

    /**
     * 加载Chrome书签并按Bookmarks Bar和Other Bookmarks分类
     */
    async loadBookmarks() {
        const [root] = await chrome.bookmarks.getTree();
        if (!root?.children) throw new Error(t('load_bookmarks_failed'));
        this.bookmarksBarData = { folders: [], bookmarks: [] };
        this.otherBookmarksData = { folders: [], bookmarks: [] };
        this.parseChromeBookmarks(root.children);
    }

    /**
     * 解析Chrome书签树，分离Bookmarks Bar和Other Bookmarks
     */
    parseChromeBookmarks(nodes) {
        for (const node of nodes) {
            const folderType = bookmarkRootType(node);
            if (folderType === 'bookmarks-bar') {
                this.parsePrimaryNode(node, 'bookmarks_bar');
            } else if (folderType === 'other') {
                this.parsePrimaryNode(node, 'other_bookmarks');
            }
        }
    }

    /**
     * 解析主要节点（Bookmarks Bar 或 Other Bookmarks）
     */
    parsePrimaryNode(node, type) {
        const data = type === 'bookmarks_bar' ? this.bookmarksBarData : this.otherBookmarksData;

        for (const child of node.children || []) {
            if (child.url) {
                // 顶级书签
                data.bookmarks.push({
                    id: child.id,
                    parentId: node.id,
                    syncing: node.syncing,
                    title: child.title?.trim() || t('unnamed_bookmark'),
                    url: child.url,
                    folderPath: []
                });
            } else if (child.children) {
                // 文件夹
                const folder = {
                    id: child.id,
                    title: child.title || chrome.i18n.getMessage('unnamed_folder'),
                    bookmarks: []
                };

                // 递归收集文件夹中的所有书签
                this.collectFolderBookmarks(child.children, folder.bookmarks, [folder.title]);

                data.folders.push(folder);
            }
        }
    }

    /**
     * 收集文件夹下的所有书签（包括子文件夹）
     */
    collectFolderBookmarks(nodes, bookmarks, parentPath) {
        const subfolders = [];
        for (const node of nodes) {
            if (node.url) {
                bookmarks.push({
                    id: node.id,
                    parentId: node.parentId,
                    title: node.title?.trim() || t('unnamed_bookmark'),
                    url: node.url,
                    folderPath: parentPath
                });
            } else if (node.children) {
                // 递归收集子文件夹中的书签
                subfolders.push(node);
            }
        }
        for (const folder of subfolders) {
            this.collectFolderBookmarks(folder.children, bookmarks, [...parentPath, folder.title || t('unnamed_folder')]);
        }
    }

    /**
     * 获取当前活动数据
     */
    getCurrentData() {
        return this.currentPrimaryTab === 'bookmarks_bar' ? this.bookmarksBarData : this.otherBookmarksData;
    }

    watchBookmarkChanges() {
        let timer;
        const refresh = () => {
            clearTimeout(timer);
            timer = setTimeout(async () => {
                try {
                    await this.loadBookmarks();
                    if (this.currentFolderId && this.currentFolderId !== 'root' &&
                        !this.getCurrentData().folders.some(folder => folder.id === this.currentFolderId)) {
                        this.currentFolderId = null;
                    }
                    const sections = document.getElementById('bookmarkSections');
                    const focusedId = sections.querySelector('.bookmark-item:focus')?.dataset.id;
                    this.render();
                    for (const [key, element] of this.sectionElements) {
                        if (!element.isConnected) this.sectionElements.delete(key);
                    }
                    if (focusedId) sections.querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();
                } catch (error) {
                    this.showBookmarkError(error);
                }
            }, 30);
        };
        const { onCreated, onRemoved, onMoved, onChanged, onChildrenReordered } = chrome.bookmarks;
        for (const event of [onCreated, onRemoved, onMoved, onChanged, onChildrenReordered]) {
            event.addListener(refresh);
        }
    }

    showBookmarkError(error) {
        this.showNotification(t('bookmark_edit_failed', error.message), 'error');
    }

    bindBookmarkSorting() {
        const content = document.querySelector('.bookmark-content');
        let source;
        let highlighted;
        const sameGroup = (first, second) => {
            if (first.parentElement.id === 'pinnedList' || second.parentElement.id === 'pinnedList') {
                return first.parentElement === second.parentElement;
            }
            return first.dataset.parentId === second.dataset.parentId;
        };
        const dropTarget = event => {
            const target = event.target.closest?.('.bookmark-item, [data-drop-folder], .primary-nav-item[data-primary]');
            if (!source?.isConnected || !target || target.dataset.id === source.dataset.id) return null;
            if (target.parentElement.id === 'pinnedList' && target.parentElement !== source.parentElement) return null;
            return target;
        };
        const dropEdge = (event, target) => {
            if (!target?.dataset.id || sameGroup(source, target)) return '';
            const rect = target.getBoundingClientRect();
            if (target.parentElement.clientWidth < 2 * rect.width) {
                return event.clientY < rect.top + rect.height / 2 ? 'top' : 'bottom';
            }
            return event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
        };
        const highlight = (item, edge = '') => {
            if (highlighted === item && (item?.dataset.dropEdge || '') === edge) return;
            if (highlighted) {
                highlighted.classList.remove('drop-target');
                delete highlighted.dataset.dropEdge;
            }
            highlighted = item;
            if (item) {
                item.classList.add('drop-target');
                if (edge) item.dataset.dropEdge = edge;
            }
        };
        const finish = () => {
            highlight(null);
            source?.classList.remove('dragging');
            source = null;
        };
        content.addEventListener('dragstart', event => {
            source = event.target.closest('.bookmark-item');
            if (!source) return;
            source.classList.add('dragging');
            event.dataTransfer.effectAllowed = 'copyMove';
        });
        document.addEventListener('dragover', event => {
            if (!source) return;
            event.preventDefault();
            const target = dropTarget(event);
            highlight(target, dropEdge(event, target));
            event.dataTransfer.dropEffect = target ? 'move' : 'none';
        });
        document.addEventListener('drop', event => {
            if (!source) return;
            event.preventDefault();
            const target = dropTarget(event);
            if (target) {
                this.moveToDropTarget(source, target, dropEdge(event, target)).catch(error => this.showBookmarkError(error));
            }
            finish();
        });
        document.addEventListener('dragend', finish);
        content.addEventListener('keydown', event => {
            const card = event.target.closest('.bookmark-item');
            if (!card || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            const previous = event.key === 'ArrowUp';
            const sibling = previous ? 'previousElementSibling' : 'nextElementSibling';
            let target = card;
            do {
                const list = target.parentElement;
                target = target[sibling];
                if (!target && list[sibling]?.matches('.bookmark-list')) {
                    target = previous ? list[sibling].lastElementChild : list[sibling].firstElementChild;
                }
            } while (target && !sameGroup(card, target));
            if (target) this.moveToDropTarget(card, target).catch(error => this.showBookmarkError(error));
        });
    }

    async moveToDropTarget(source, target, edge) {
        if (target.dataset.primary) {
            const rootType = target.dataset.primary === 'bookmarks_bar' ? 'bookmarks-bar' : 'other';
            return this.showMoveDialog(source, rootType);
        }
        const after = edge ? edge === 'right' || edge === 'bottom' :
            Boolean(source.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (target.parentElement.id === 'pinnedList') {
            const url = source.getAttribute('href');
            const anchor = target.getAttribute('href');
            await this.updatePinnedBookmarks(pins => {
                if (!pins.includes(url) || !pins.includes(anchor) || url === anchor) return pins;
                const next = pins.filter(pin => pin !== url);
                next.splice(next.indexOf(anchor) + Number(after), 0, url);
                return next;
            });
            return;
        }

        const anchorId = target.dataset.id;
        const parentId = target.dataset.dropFolder ?? target.dataset.parentId;
        const [bookmark, anchor] = await chrome.bookmarks.get(anchorId ? [source.dataset.id, anchorId] : source.dataset.id);
        if (bookmark.parentId !== source.dataset.parentId || (anchor && anchor.parentId !== parentId)) return;
        const destination = { parentId };
        // Chrome 接受移出原书签之前的插入位置，索引也包含子文件夹。
        if (anchor) destination.index = anchor.index + Number(after);
        await chrome.bookmarks.move(bookmark.id, destination);
    }

    /**
     * 绑定事件监听器
     */
    bindEvents() {
        const searchInput = document.getElementById('searchInput');
        const clearSearch = document.getElementById('clearSearch');

        for (const tab of document.querySelectorAll('.primary-nav-item')) {
            tab.addEventListener('click', () => this.switchPrimaryTab(tab.dataset.primary));
        }

        // 搜索模式切换
        document.getElementById('searchModeToggle').addEventListener('click', () => this.toggleSearchMode());

        // 搜索功能
        searchInput.addEventListener('input', (e) => {
            this.handleSearchInput(e.target.value);
        });

        // 键盘事件处理
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && this.searchTerm && this.searchMode === 'web') {
                this.performWebSearch();
            }
        });

        // 清除搜索
        clearSearch.addEventListener('click', () => {
            this.clearSearch();
        });

        document.getElementById('emptyAction').addEventListener('click', () => {
            if (this.searchTerm) {
                this.clearSearch();
            } else {
                chrome.tabs.create({ url: 'chrome://bookmarks' });
            }
        });

        // 左侧导航
        document.getElementById('folderNavigation').addEventListener('click', (e) => {
            const navItem = e.target.closest('.folder-nav-item');
            if (navItem) {
                const folderId = navItem.dataset.folderId;
                this.selectFolder(folderId);
            }
        });

        for (const button of document.querySelectorAll('[data-chrome-page]')) {
            button.addEventListener('click', () => chrome.tabs.create({ url: button.dataset.chromePage }));
        }

        // 设置按钮
        document.getElementById('settingsBtn').addEventListener('click', () => {
            this.openSettingsModal();
        });

        // 键盘快捷键
        document.addEventListener('keydown', (e) => {
            // Tab键快速切换搜索模式
            if (e.key === 'Tab' && !e.shiftKey && document.activeElement === searchInput) {
                e.preventDefault();
                this.toggleSearchMode();
            }

            // Ctrl+K 聚焦搜索
            if (e.ctrlKey && e.key === 'k') {
                e.preventDefault();
                searchInput.focus();
                searchInput.scrollIntoView({ block: 'nearest' });
            }

            // Escape 清除搜索或关闭设置弹窗
            if (e.key === 'Escape') {
                if (this.contextMenuTarget) {
                    this.hideContextMenu();
                    return;
                }
                const settingsModal = document.getElementById('settingsModal');
                const qrcodeModal = document.getElementById('qrcodeModal');

                // 优先关闭设置弹窗
                if (settingsModal && settingsModal.classList.contains('show')) {
                    this.closeSettingsModal();
                    return;
                }

                // 其次关闭二维码弹窗
                if (qrcodeModal && qrcodeModal.classList.contains('show')) {
                    this.hideQRCodeModal();
                    return;
                }

                const expanded = document.querySelector('.main-header [aria-expanded="true"]');
                if (expanded) {
                    this.closeMobileActionsMenu();
                    this.closeMobileNavigationPanel();
                    expanded.focus();
                    return;
                }

                // 最后清除搜索
                searchInput.blur();
                if (this.searchTerm) {
                    this.clearSearch();
                }
            }
        });

        this.watchFavicons(document.getElementById('pinnedList'));

        document.getElementById('closeQrcodeBtn').onclick = () => this.hideQRCodeModal();
        document.querySelector('.qrcode-overlay').onclick = () => this.hideQRCodeModal();
        this.bindSettingsEvents();
        this.bindContextMenuEvents();
        this.bindBookmarkSorting();
        this.bindMobileActionsMenu();
        this.bindMobileNavigationToggle();
        this.bindResponsiveHandlers();
    }

    /**
     * 绑定右键菜单相关事件
     */
    bindContextMenuEvents() {
        // 右键菜单项点击事件
        const contextMenu = document.getElementById('contextMenu');
        const moveDialog = document.getElementById('moveBookmarkDialog');
        moveDialog.addEventListener('keydown', event => event.stopPropagation());
        moveDialog.querySelector('form').addEventListener('submit', event => {
            const parentId = event.submitter?.value;
            if (parentId) chrome.bookmarks.move(moveDialog.dataset.bookmarkId, { parentId })
                .catch(error => this.showBookmarkError(error));
        });
        contextMenu.addEventListener('click', event => {
            const item = event.target.closest('[data-action]');
            if (item) {
                event.stopPropagation();
                this.handleContextMenuClick(item.dataset.action);
            }
        });

        // 点击其他地方隐藏右键菜单
        document.addEventListener('click', (e) => {
            if (!contextMenu.contains(e.target)) {
                this.hideContextMenu();
            }
        });

        // 右键菜单事件委托（处理动态生成的书签项）
        document.addEventListener('contextmenu', (e) => {
            const bookmarkItem = e.target.closest('.bookmark-item');
            if (bookmarkItem) {
                e.preventDefault();
                this.showContextMenu(e.clientX, e.clientY, bookmarkItem);
            }
        });
    }

    /**
     * 绑定移动端操作菜单
     */
    bindMobileActionsMenu() {
        const toggleBtn = document.getElementById('mobileActionsToggle');
        const actions = document.getElementById('headerActions');
        if (!toggleBtn || !actions) return;

        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleBtn.setAttribute('aria-expanded', actions.classList.toggle('open'));
        });

        actions.addEventListener('click', () => this.closeMobileActionsMenu());
        document.addEventListener('click', (e) => {
            if (!actions.contains(e.target) && !toggleBtn.contains(e.target)) {
                this.closeMobileActionsMenu();
            }
        });
    }

    /**
     * 绑定移动端导航折叠
     */
    bindMobileNavigationToggle() {
        const toggleBtn = document.getElementById('mobileNavToggle');
        const sidebar = document.querySelector('.secondary-navigation');
        const backdrop = document.getElementById('navBackdrop');
        if (!toggleBtn || !sidebar) return;

        const toggleNav = (e) => {
            if (window.innerWidth > 768) return;
            if (e) {
                e.stopPropagation();
            }
            const isOpen = sidebar.classList.toggle('open');
            toggleBtn.setAttribute('aria-expanded', isOpen);
            if (backdrop) {
                backdrop.classList.toggle('show', isOpen);
            }
        };

        toggleBtn.addEventListener('click', toggleNav);
        backdrop?.addEventListener('click', () => this.closeMobileNavigationPanel());

        document.addEventListener('click', (e) => {
            if (window.innerWidth > 768) return;
            if (!sidebar.contains(e.target) && !toggleBtn.contains(e.target)) {
                this.closeMobileNavigationPanel();
            }
        });
    }

    /**
     * 绑定窗口尺寸变化
     */
    bindResponsiveHandlers() {
        window.addEventListener('resize', () => {
            if (window.innerWidth > 768) {
                this.closeMobileNavigationPanel();
            }
            if (!document.getElementById('mobileActionsToggle').offsetWidth) {
                this.closeMobileActionsMenu();
            }
        });
    }

    /**
     * 关闭移动端导航抽屉
     */
    closeMobileNavigationPanel() {
        const sidebar = document.querySelector('.secondary-navigation');
        const toggleBtn = document.getElementById('mobileNavToggle');
        const backdrop = document.getElementById('navBackdrop');
        sidebar?.classList.remove('open');
        toggleBtn?.setAttribute('aria-expanded', 'false');
        backdrop?.classList.remove('show');
    }

    /**
     * 关闭移动端操作菜单
     */
    closeMobileActionsMenu() {
        const actions = document.getElementById('headerActions');
        const toggleBtn = document.getElementById('mobileActionsToggle');
        actions?.classList.remove('open');
        toggleBtn?.setAttribute('aria-expanded', 'false');
    }

    /**
     * 更新移动端面包屑
     */
    updateMobileBreadcrumb() {
        const label = document.getElementById('mobileNavLabel');
        if (!label) return;

        const primaryLabel = t(this.currentPrimaryTab);

        let detailLabel = t('all_bookmarks');
        const data = this.getCurrentData();
        if (this.currentFolderId && this.currentFolderId !== 'root' && data?.folders) {
            const folder = data.folders.find(f => f.id === this.currentFolderId);
            if (folder) {
                detailLabel = folder.title;
            }
        }

        label.textContent = `${primaryLabel} › ${detailLabel}`;
        const title = document.getElementById('viewTitle');
        title.textContent = detailLabel;
        title.title = detailLabel;
    }

    /**
     * 切换主标签
     */
    switchPrimaryTab(tab) {
        if (this.currentPrimaryTab === tab) return;

        this.currentPrimaryTab = tab;
        this.currentFolderId = null;

        // 更新一级导航状态
        document.querySelectorAll('.primary-nav-item').forEach(item => {
            const selected = item.dataset.primary === tab;
            item.classList.toggle('active', selected);
            item.setAttribute('aria-pressed', String(selected));
        });

        // 更新二级导航标题
        document.getElementById('secondaryNavTitle').textContent = t(tab);

        // 重新渲染界面（保持搜索状态）
        this.renderNavigation();
        this.renderBookmarkContent();
        this.animateGroupChange();
        this.smoothScroll(document.querySelector('.bookmark-content'), 0, 160);
    }

    /**
     * 切换搜索模式
     */
    toggleSearchMode() {
        this.searchMode = this.searchMode === 'bookmark' ? 'web' : 'bookmark';
        this.updateSearchModeUI();
        this.updateSearchPlaceholder();
        if (this.searchTerm) this.renderBookmarkContent();
    }

    /**
     * 更新搜索模式UI
     */
    updateSearchModeUI() {
        const toggleBtn = document.getElementById('searchModeToggle');
        const searchIcon = toggleBtn?.querySelector('.search-icon');
        const webIcon = toggleBtn?.querySelector('.web-icon');

        if (searchIcon && webIcon) {
            if (this.searchMode === 'bookmark') {
                searchIcon.style.display = 'block';
                webIcon.style.display = 'none';
            } else {
                searchIcon.style.display = 'none';
                webIcon.style.display = 'block';
            }
        }
    }

    /**
     * 处理搜索输入
     */
    handleSearchInput(value) {
        this.searchTerm = value.trim();
        document.getElementById('clearSearch').classList.toggle('hidden', !this.searchTerm);
        this.renderBookmarkContent();
    }

    /**
     * 清除搜索
     */
    clearSearch() {
        document.getElementById('searchInput').value = '';
        this.handleSearchInput('');
    }

    /**
     * 执行网络搜索（使用 Chrome Search API）
     */
    performWebSearch() {
        if (this.searchTerm && chrome.search) {
            chrome.search.query({
                text: this.searchTerm,
                disposition: 'NEW_TAB'
            }).catch(error => {
                console.error('搜索失败:', error);
                // 降级方案：使用浏览器的默认搜索引擎
                this.showNotification('搜索功能不可用', 'warning');
            });
        }
    }

    /**
     * 选择文件夹
     */
    selectFolder(folderId) {
        const groupChanged = (this.currentFolderId ?? 'root') !== folderId;
        this.currentFolderId = folderId;

        // 更新导航状态
        document.querySelectorAll('.folder-nav-item').forEach(item => {
            const selected = item.dataset.folderId === folderId;
            item.classList.toggle('active', selected);
            item.querySelector('button').setAttribute('aria-current', String(selected));
        });

        if (groupChanged) {
            this.renderBookmarkContent();
            this.animateGroupChange();
        }

        const container = document.querySelector('.bookmark-content');
        if (container) {
            this.smoothScroll(container, 0, 160);
        }

        this.updateMobileBreadcrumb();
        this.closeMobileNavigationPanel();
    }

    /**
     * 自定义滚动动画，提升跳转速度的同时保留平滑过渡
     */
    smoothScroll(container, targetY, duration = 220) {
        if (!container) return;

        if (this.scrollAnimationFrame) {
            cancelAnimationFrame(this.scrollAnimationFrame);
            this.scrollAnimationFrame = null;
        }

        const startY = container.scrollTop;
        const distance = targetY - startY;
        if (distance === 0) return;
        const startTime = performance.now();
        const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

        const step = (currentTime) => {
            const elapsed = currentTime - startTime;
            const progress = Math.min(elapsed / duration, 1);
            const easedProgress = easeOutCubic(progress);
            container.scrollTop = startY + distance * easedProgress;

            if (progress < 1) {
                this.scrollAnimationFrame = requestAnimationFrame(step);
            } else {
                this.scrollAnimationFrame = null;
            }
        };

        this.scrollAnimationFrame = requestAnimationFrame(step);
    }

    /**
     * 渲染整个界面
     */
    render() {
        this.renderNavigation();
        this.renderPinnedSection(); // 渲染置顶区域
        this.renderBookmarkContent();
    }

    /**
     * 渲染左侧导航
     */
    renderNavigation() {
        const navigation = document.getElementById('folderNavigation');
        const data = this.getCurrentData();
        const isAllActive = !this.currentFolderId || this.currentFolderId === 'root';

        // 添加"全部"导航项
        let html = `
            <li class="folder-nav-item ${isAllActive ? 'active' : ''}" data-folder-id="root">
                <button type="button" class="nav-item-content" aria-current="${isAllActive}">
                    <svg class="nav-folder-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                        <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.2"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.2"/>
                        <rect x="3.5" y="14" width="6.5" height="6.5" rx="1.2"/><rect x="14" y="14" width="6.5" height="6.5" rx="1.2"/>
                    </svg>
                    <span class="nav-folder-name">${t('all_bookmarks')}</span>
                    <span class="nav-bookmark-count">${this.calculateTotalBookmarks(data)}</span>
                </button>
            </li>
        `;

        // 添加文件夹导航
        data.folders.forEach(folder => {
            const isActive = this.currentFolderId === folder.id;
            const title = this.escapeHtml(folder.title);

            html += `
                <li class="folder-nav-item ${isActive ? 'active' : ''}" data-folder-id="${folder.id}" data-drop-folder="${folder.id}">
                    <button type="button" class="nav-item-content" aria-current="${isActive}" title="${title}">
                        <svg class="nav-folder-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
                            <path d="M3 8V6a1.5 1.5 0 0 1 1.5-1.5H10l2.3 3H20A1.5 1.5 0 0 1 21.5 9v9.5A1.5 1.5 0 0 1 20 20H4.5A1.5 1.5 0 0 1 3 18.5V8z"/>
                        </svg>
                        <span class="nav-folder-name">${title}</span>
                        <span class="nav-bookmark-count">${folder.bookmarks.length}</span>
                    </button>
                </li>
            `;
        });

        navigation.innerHTML = html;

        // 更新文件夹数量
        document.getElementById('folderCount').textContent = data.folders.length;
        this.updateMobileBreadcrumb();
    }

    /**
     * 计算当前数据下的总书签数
     */
    calculateTotalBookmarks(data) {
        if (!data) return 0;
        const folderBookmarks = data.folders.reduce((sum, folder) => sum + (folder.bookmarks?.length || 0), 0);
        return (data.bookmarks?.length || 0) + folderBookmarks;
    }

    animateGroupChange() {
        const content = document.querySelector('#bookmarkSections:not(:empty), #emptyState:not(.hidden)');
        this.groupAnimation = content?.animate({
            opacity: [0.4, 1],
            transform: ['translateY(4px)', 'none']
        }, {
            duration: 200,
            easing: 'ease-out'
        });
    }

    /**
     * 渲染书签内容
     */
    renderBookmarkContent() {
        this.groupAnimation?.cancel();
        this.groupAnimation = null;
        const container = document.getElementById('bookmarkSections');
        const emptyState = document.getElementById('emptyState');
        if (this.searchMode === 'web' && this.searchTerm) {
            container.replaceChildren();
            emptyState.classList.add('hidden');
            return;
        }

        const data = this.getCurrentData();
        let sections;
        if (this.searchTerm) {
            const bookmarks = this.filterBookmarks(data);
            sections = bookmarks.length ? [{ id: 'search_results', title: t('search_results_title'), bookmarks }] : [];
        } else {
            sections = this.getVisibleSections(data).flatMap(section => this.groupSiblingBookmarks(section));
        }

        container.classList.toggle('folder-view', sections.length === 1 &&
            this.currentFolderId !== 'root' && sections[0].id === this.currentFolderId);
        let next = container.firstElementChild;
        for (const section of sections) {
            const element = this.renderBookmarkSection(section);
            if (element !== next) container.insertBefore(element, next);
            next = element.nextElementSibling;
        }
        while (container.childElementCount > sections.length) container.lastElementChild.remove();
        emptyState.classList.toggle('hidden', sections.length > 0);
        if (!sections.length) this.updateEmptyState();
    }

    groupSiblingBookmarks(section) {
        const bookmarks = section.bookmarks;
        const parentId = section.id === 'root' ? bookmarks[0].parentId : section.id;
        if (bookmarks.every(bookmark => bookmark.parentId === parentId)) return [section];

        const groups = new Map();
        for (const bookmark of bookmarks) {
            if (!groups.has(bookmark.parentId)) {
                const path = bookmark.folderPath;
                const title = path.length ? path.join(' › ') :
                    section.title + ' · ' + t(bookmark.syncing ? 'account_folders' : 'device_folders');
                groups.set(bookmark.parentId, { id: bookmark.parentId, title, bookmarks: [] });
            }
            groups.get(bookmark.parentId).bookmarks.push(bookmark);
        }
        return [...groups.values()];
    }

    /**
     * 过滤书签
     */
    filterBookmarks(data) {
        const searchTerm = this.searchTerm.toLowerCase();
        const allBookmarks = this.getVisibleSections(data).flatMap(section => section.bookmarks);

        return allBookmarks.filter(bookmark =>
            bookmark.title.toLowerCase().includes(searchTerm) ||
            bookmark.url.toLowerCase().includes(searchTerm) ||
            bookmark.folderPath.some(path => path.toLowerCase().includes(searchTerm))
        );
    }

    getVisibleSections(data) {
        if (this.currentFolderId && this.currentFolderId !== 'root') {
            const folder = data.folders.find(item => item.id === this.currentFolderId);
            return folder?.bookmarks.length ? [folder] : [];
        }

        const sections = data.folders.filter(folder => folder.bookmarks.length);
        if (data.bookmarks.length) {
            sections.unshift({ id: 'root', title: t(this.currentPrimaryTab), bookmarks: data.bookmarks });
        }
        return sections;
    }

    /**
     * 渲染单个书签分组
     */
    renderBookmarkSection(section) {
        const id = `section-${section.id}`;
        const key = section.id === 'root' ? this.currentPrimaryTab : section.id;
        const isSearch = section.id === 'search_results';
        let element = isSearch ? document.getElementById(id) : this.sectionElements.get(key);
        if (!element) {
            element = document.createElement('div');
            element.id = id;
            element.className = 'bookmark-section';
            element.innerHTML = `<div class="bookmark-section-header">
                <h2 class="bookmark-section-title"></h2><span class="bookmark-section-count"></span>
            </div>`;
            this.watchFavicons(element);
            if (!isSearch) this.sectionElements.set(key, element);
        }
        if (!isSearch) {
            element.dataset.dropFolder = section.id === 'root' ? section.bookmarks[0].parentId : section.id;
        }
        const header = element.firstElementChild;
        header.firstElementChild.textContent = section.title;
        header.lastElementChild.textContent = section.bookmarks.length;

        let last = header;
        for (let i = 0; i < section.bookmarks.length; i += CARDS_PER_GRID) {
            let list = last.nextElementSibling;
            if (!list) {
                list = document.createElement('div');
                list.className = 'bookmark-list';
                element.append(list);
            }
            this.updateBookmarkList(list, section.bookmarks.slice(i, i + CARDS_PER_GRID));
            last = list;
        }
        while (last.nextElementSibling) last.nextElementSibling.remove();
        return element;
    }

    updateBookmarkList(list, bookmarks) {
        const previous = list.bookmarks ?? [];
        list.bookmarks = bookmarks;
        if (previous.length === bookmarks.length && previous.every((old, i) => {
            const item = bookmarks[i];
            return old === item || (old.id === item.id && old.parentId === item.parentId &&
                old.title === item.title && old.url === item.url);
        })) return;

        list.style.setProperty('--card-count', bookmarks.length);
        if (bookmarks.length < previous.length) {
            const keep = new Set(bookmarks);
            const retained = previous.filter(item => keep.has(item));
            if (retained.length === bookmarks.length && retained.every((item, i) => item === bookmarks[i])) {
                for (let i = previous.length - 1; i >= 0; i--) {
                    if (!keep.has(previous[i])) list.children[i].remove();
                }
                return;
            }
        }
        list.innerHTML = bookmarks.map(bookmark => this.renderBookmarkItem(bookmark)).join('');
    }

    /**
     * 渲染单个书签项
     */
    renderBookmarkItem(bookmark) {
        const bookmarkTitle = this.escapeHtml(bookmark.title);
        const pageUrl = encodeURIComponent(bookmark.url);
        return `<a class="bookmark-item" href="${this.escapeHtml(bookmark.url)}" data-id="${bookmark.id}" ` +
            `data-parent-id="${bookmark.parentId}" title="${bookmarkTitle}" draggable="true" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">` +
            `<span class="bookmark-favicon"><img src="/_favicon/?pageUrl=${pageUrl}&amp;size=32" alt="" loading="lazy" draggable="false"></span>` +
            `<span class="bookmark-title">${bookmarkTitle}</span></a>`;
    }

    watchFavicons(container) {
        container.addEventListener('load', ({ target }) => {
            if (!target.matches('.bookmark-favicon img')) return;
            const card = target.closest('.bookmark-item');
            requestIdleCallback(() => this.extractAndApplyColor(target, card));
        }, true);
    }

    extractAndApplyColor(img, item) {
        try {
            const cachedColor = this.faviconColors.get(img.src);
            if (cachedColor) {
                item.style.setProperty('--favicon-color', cachedColor);
                return;
            }
            const size = 32;
            if (!this.faviconContext) {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = size;
                this.faviconContext = canvas.getContext('2d', { willReadFrequently: true });
            }
            const ctx = this.faviconContext;
            if (!ctx) return;
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(img, 0, 0, size, size);
            const { data } = ctx.getImageData(0, 0, size, size);

            // 统计颜色
            const colorCounts = {};
            let maxCount = 0;
            let dominantColor = { r: 128, g: 128, b: 128 };

            // 采样步长（跳过一些像素提高性能）
            const step = 4;
            const quantize = val => Math.round(val / 16) * 16;

            for (let i = 0; i < data.length; i += 4 * step) {
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                const a = data[i + 3];

                // 跳过透明像素
                if (a < 128) continue;

                // 跳过接近白色或黑色的颜色
                const brightness = (r + g + b) / 3;
                if (brightness > 240 || brightness < 15) continue;

                // 将颜色量化到相近的值（减少颜色数量）
                const key = `${quantize(r)}-${quantize(g)}-${quantize(b)}`;

                if (!colorCounts[key]) {
                    colorCounts[key] = { r, g, b, count: 0 };
                }
                colorCounts[key].count++;

                if (colorCounts[key].count > maxCount) {
                    maxCount = colorCounts[key].count;
                    dominantColor = colorCounts[key];
                }
            }

            // 应用颜色到卡片背景变量，交给 CSS 统一混合
            const rgbColor = `rgba(${dominantColor.r}, ${dominantColor.g}, ${dominantColor.b}, 0.18)`;
            this.faviconColors.set(img.src, rgbColor);
            item.style.setProperty('--favicon-color', rgbColor);

        } catch (error) {
            this.faviconContext = null;
            console.error('提取图标颜色失败:', error);
            // 出错时使用默认背景（不做任何操作）
        }
    }

    /**
     * 更新空状态
     */
    updateEmptyState() {
        const emptyState = document.getElementById('emptyState');
        const titleElement = emptyState.querySelector('h3');
        const descElement = emptyState.querySelector('p');
        const action = document.getElementById('emptyAction');
        action.textContent = t(this.searchTerm ? 'clear_search' : 'bookmarks_manager');
        action.hidden = false;

        if (this.searchMode === 'bookmark' && this.searchTerm) {
            titleElement.textContent = t('no_matching_bookmarks');
            descElement.textContent = t('no_matching_bookmarks_desc', this.searchTerm);
        } else {
            titleElement.textContent = t('no_bookmarks');
            descElement.textContent = t('no_bookmarks_desc');
        }
    }

    /**
     * 显示/隐藏加载状态
     */
    showLoading(show) {
        const loadingOverlay = document.getElementById('loadingOverlay');
        loadingOverlay.classList.toggle('hidden', !show);
    }

    /**
     * 显示错误信息
     */
    showError(message) {
        const bookmarkSections = document.getElementById('bookmarkSections');
        const emptyState = document.getElementById('emptyState');

        bookmarkSections.innerHTML = '';
        emptyState.classList.remove('hidden');
        document.getElementById('emptyAction').hidden = true;
        emptyState.querySelector('h3').textContent = t('error_title');
        emptyState.querySelector('p').textContent = message;
    }

    /**
     * HTML转义
     */
    escapeHtml(text) {
        return String(text ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /**
     * 加载设置
     */
    async loadSettings() {
        try {
            const { marklauncher_settings } = await chrome.storage.sync.get('marklauncher_settings');
            Object.assign(this.settings, marklauncher_settings);
        } catch (error) {
            this.showNotification(t('sync_network_error', error.message), 'warning');
        }
    }

    /**
     * 保存设置
     */
    async saveSettings() {
        try {
            await chrome.storage.sync.set({ marklauncher_settings: this.settings });
            this.showNotification(t('settings_saved'), 'success', 2000);
        } catch (error) {
            this.showNotification(t('sync_network_error', error.message), 'warning');
        }
    }

    /**
     * 打开设置弹窗
     */
    openSettingsModal() {
        document.getElementById('settingsModal').classList.add('show');
    }

    /**
     * 关闭设置弹窗
     */
    closeSettingsModal() {
        const modal = document.getElementById('settingsModal');
        modal.classList.remove('show');
    }

    /**
     * 绑定设置相关事件
     */
    bindSettingsEvents() {
        // 关闭按钮
        const closeBtn = document.getElementById('closeSettingsBtn');
        closeBtn.onclick = () => this.closeSettingsModal();

        // 点击遮罩层关闭
        const overlay = document.querySelector('.settings-overlay');
        overlay.onclick = () => this.closeSettingsModal();

        // 左侧导航切换
        const navItems = document.querySelectorAll('.settings-nav-item');
        navItems.forEach(item => {
            item.onclick = () => {
                const panelName = item.dataset.panel;
                this.switchSettingsPanel(panelName);
            };
        });

        // 主题选择
        const themeRadios = document.querySelectorAll('input[name="themePreference"]');
        themeRadios.forEach(radio => {
            radio.onchange = (e) => {
                if (e.target.checked) {
                    this.applyTheme(e.target.value);
                    this.saveSettings();
                }
            };
        });
    }

    /**
     * 切换设置面板
     */
    switchSettingsPanel(panelName) {
        // 更新导航状态
        document.querySelectorAll('.settings-nav-item').forEach(item => {
            item.classList.remove('active');
        });
        document.querySelector(`[data-panel="${panelName}"]`).classList.add('active');

        // 更新面板显示
        document.querySelectorAll('.settings-panel').forEach(panel => {
            panel.classList.remove('active');
        });

        if (panelName === 'appearance') {
            document.getElementById('appearancePanel').classList.add('active');
        } else if (panelName === 'about') {
            document.getElementById('aboutPanel').classList.add('active');
        }
    }

    /**
     * 更新搜索栏提示词
     */
    updateSearchPlaceholder() {
        const searchInput = document.getElementById('searchInput');
        if (!searchInput) return;

        searchInput.placeholder = t(this.searchMode === 'bookmark' ? 'search_bookmarks' : 'search_web');
        searchInput.setAttribute('aria-label', searchInput.placeholder);
    }

    // ========== 通知系统 ==========

    /**
     * 显示通知消息
     * @param {string} message - 通知消息
     * @param {string} type - 通知类型: 'success', 'warning', 'error', 'info'
     * @param {number} duration - 显示时长(毫秒)，0表示不自动关闭
     */
    showNotification(message, type = 'info', duration = 4000) {
        const container = document.getElementById('notificationContainer');
        if (!container) return;

        // 创建通知元素
        const notification = document.createElement('div');
        notification.className = `notification ${type}`;

        // 图标
        const iconMap = {
            success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>',
            warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
            error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
            info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>'
        };

        // 构建通知HTML
        notification.innerHTML = `
            <div class="notification-icon">${iconMap[type] || iconMap.info}</div>
            <div class="notification-content">
                <div class="notification-message">${this.escapeHtml(message)}</div>
            </div>
            <button class="notification-close" aria-label="${this.escapeHtml(t('close'))}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        `;

        // 添加到容器
        container.appendChild(notification);

        // 绑定关闭按钮事件
        const closeBtn = notification.querySelector('.notification-close');
        closeBtn.addEventListener('click', () => {
            this.removeNotification(notification);
        });

        // 自动关闭
        if (duration > 0) {
            setTimeout(() => {
                this.removeNotification(notification);
            }, duration);
        }
    }

    /**
     * 移除通知
     */
    removeNotification(notification) {
        if (!notification || !notification.parentNode) return;
        notification.classList.add('removing');
        notification.addEventListener('animationend', () => {
            if (notification.parentNode) {
                notification.parentNode.removeChild(notification);
            }
        });
    }

    // ========== 置顶功能相关方法 ==========

    /**
     * 加载置顶书签数据
     */
    async loadPinnedBookmarks() {
        let receivedChange = false;
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'sync' || !changes[PINNED_STORAGE_KEY]) return;
            const entries = changes[PINNED_STORAGE_KEY].newValue ?? [];
            if (!Array.isArray(entries)) return;
            receivedChange = true;
            this.applyPinnedBookmarks(this.resolvePinnedUrls(entries));
        });
        const initial = await this.updatePinnedBookmarks();
        // 读取期间若收到了更新，保留事件带来的列表。
        if (!receivedChange) {
            this.pinnedBookmarks = initial ?? this.resolvePinnedUrls(this.loadPinnedBookmarksFromLocalStorage());
        }
    }

    /**
     * 从localStorage加载置顶书签
     */
    loadPinnedBookmarksFromLocalStorage() {
        try {
            const saved = JSON.parse(localStorage.getItem(PINNED_STORAGE_KEY));
            return Array.isArray(saved) ? saved : [];
        } catch (error) {
            console.error('从localStorage加载置顶书签失败:', error);
            return [];
        }
    }

    async readSyncedPins() {
        const result = await chrome.storage.sync.get(PINNED_STORAGE_KEY);
        const pins = result[PINNED_STORAGE_KEY] ?? [];
        if (!Array.isArray(pins)) throw new Error('置顶列表格式无效');
        return pins;
    }

    resolvePinnedUrls(entries) {
        if (!entries.some(isLegacyBookmarkId)) return [...new Set(entries)];
        const urlsById = new Map(this.getAllBookmarks().map(bookmark => [bookmark.id, bookmark.url]));
        return [...new Set(entries.map(entry => urlsById.get(String(entry)) ?? entry))];
    }

    applyPinnedBookmarks(pins) {
        if (this.pinnedBookmarks.length === pins.length &&
            pins.every((url, index) => url === this.pinnedBookmarks[index])) {
            return;
        }

        this.pinnedBookmarks = pins;
        this.renderPinnedSection();
    }

    async updatePinnedBookmarks(change) {
        let current;
        try {
            return await navigator.locks.request(PINNED_STORAGE_KEY, async () => {
                const saved = await this.readSyncedPins();
                const local = this.loadPinnedBookmarksFromLocalStorage();
                // 旧版备用 ID 属于本机。未解析的 ID 留在原处，避免其他设备将其匹配到不同网址。
                const localPins = this.resolvePinnedUrls(local);
                const pendingLocal = localPins.filter(isLegacyBookmarkId);
                current = this.resolvePinnedUrls(saved.concat(localPins.filter(entry => !isLegacyBookmarkId(entry))));

                const next = change ? change(current) : current;
                if (saved.length !== next.length || saved.some((entry, index) => entry !== next[index])) {
                    await chrome.storage.sync.set({ [PINNED_STORAGE_KEY]: next });
                }
                if (pendingLocal.length < local.length) {
                    if (pendingLocal.length) localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(pendingLocal));
                    else localStorage.removeItem(PINNED_STORAGE_KEY);
                }
                return next;
            });
        } catch (error) {
            console.error('更新置顶书签失败:', error);
            const message = error.message.includes('QUOTA')
                ? t('sync_quota_error')
                : t('sync_network_error', error.message);
            this.showNotification(message, 'warning');
            return current;
        }
    }

    /**
     * 置顶书签
     * @param {string} bookmarkUrl - 书签URL
     */
    async pinBookmark(bookmarkUrl) {
        await this.updatePinnedBookmarks(pins => pins.includes(bookmarkUrl) ? pins : [...pins, bookmarkUrl]);
    }

    /**
     * 取消置顶书签
     * @param {string} bookmarkUrl - 书签URL
     */
    async unpinBookmark(bookmarkUrl) {
        await this.updatePinnedBookmarks(pins => pins.filter(url => url !== bookmarkUrl));
    }

    /**
     * 检查书签是否已置顶
     * @param {string} bookmarkUrl - 书签URL
     */
    isBookmarkedPinned(bookmarkUrl) {
        return this.pinnedBookmarks.includes(bookmarkUrl);
    }

    /**
     * 获取所有置顶书签的完整信息
     */
    getPinnedBookmarksData() {
        if (!this.pinnedBookmarks.length) return [];
        const byUrl = new Map();
        for (const bookmark of this.getAllBookmarks()) {
            if (!byUrl.has(bookmark.url)) byUrl.set(bookmark.url, bookmark);
        }
        return this.pinnedBookmarks.map(url => byUrl.get(url)).filter(Boolean);
    }

    /**
     * 获取所有书签（包括书签栏和其他书签）
     */
    getAllBookmarks() {
        return this.bookmarksBarData.bookmarks.concat(
            this.otherBookmarksData.bookmarks,
            this.bookmarksBarData.folders.flatMap(folder => folder.bookmarks),
            this.otherBookmarksData.folders.flatMap(folder => folder.bookmarks)
        );
    }

    /**
     * 渲染置顶区域
     */
    renderPinnedSection() {
        const pinnedSection = document.getElementById('pinnedSection');
        const pinnedList = document.getElementById('pinnedList');
        const focusedId = pinnedList.querySelector('.bookmark-item:focus')?.dataset.id;
        const pinnedCount = document.getElementById('pinnedCount');

        const pinnedBookmarksData = this.getPinnedBookmarksData();

        pinnedSection.style.display = pinnedBookmarksData.length ? 'block' : 'none';
        pinnedCount.textContent = pinnedBookmarksData.length;
        this.updateBookmarkList(pinnedList, pinnedBookmarksData);
        if (focusedId) pinnedList.querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();
    }

    /**
     * 显示右键菜单
     */
    showContextMenu(x, y, bookmarkItem) {
        const contextMenu = document.getElementById('contextMenu');
        const pinAction = contextMenu.querySelector('[data-action="pin"]');
        const unpinAction = contextMenu.querySelector('[data-action="unpin"]');

        this.contextMenuTarget = bookmarkItem;
        const bookmarkUrl = bookmarkItem.getAttribute('href');
        const isPinned = this.isBookmarkedPinned(bookmarkUrl);

        // 根据置顶状态显示/隐藏对应选项
        pinAction.style.display = isPinned ? 'none' : 'flex';
        unpinAction.style.display = isPinned ? 'flex' : 'none';

        // 设置菜单位置
        contextMenu.style.left = x + 'px';
        contextMenu.style.top = y + 'px';
        contextMenu.style.display = 'block';

        // 确保菜单不会超出视窗
        this.adjustContextMenuPosition(contextMenu);
        contextMenu.querySelector('[data-action="move_bookmark"]').focus({ preventScroll: true });
    }

    /**
     * 隐藏右键菜单
     */
    hideContextMenu() {
        const contextMenu = document.getElementById('contextMenu');
        if (contextMenu.contains(document.activeElement) && this.contextMenuTarget?.isConnected) {
            this.contextMenuTarget.focus({ preventScroll: true });
        }
        contextMenu.style.display = 'none';
        this.contextMenuTarget = null;
    }

    /**
     * 调整右键菜单位置，防止超出视窗
     */
    adjustContextMenuPosition(menu) {
        const rect = menu.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        let left = parseInt(menu.style.left);
        let top = parseInt(menu.style.top);

        // 防止右边溢出
        if (rect.right > viewportWidth) {
            left = left - (rect.right - viewportWidth);
            menu.style.left = left + 'px';
        }

        // 防止下边溢出
        if (rect.bottom > viewportHeight) {
            top = top - (rect.bottom - viewportHeight);
            menu.style.top = top + 'px';
        }

        // 防止左边溢出
        if (left < 0) {
            menu.style.left = '0px';
        }

        // 防止上边溢出
        if (top < 0) {
            menu.style.top = '0px';
        }
    }

    /**
     * 处理右键菜单点击
     */
    handleContextMenuClick(action) {
        if (!this.contextMenuTarget) return;

        const bookmarkUrl = this.contextMenuTarget.getAttribute('href');
        const bookmarkTitle = this.contextMenuTarget.title;

        switch (action) {
            case 'open_new_tab':
                if (chrome.tabs && chrome.tabs.create) {
                    chrome.tabs.create({ url: bookmarkUrl });
                } else {
                    window.open(bookmarkUrl, '_blank');
                }
                break;
            case 'copy_link':
                this.copyToClipboard(bookmarkUrl);
                break;
            case 'pin':
                this.pinBookmark(bookmarkUrl);
                break;
            case 'unpin':
                this.unpinBookmark(bookmarkUrl);
                break;
            case 'qrcode':
                this.showQRCodeModal(bookmarkUrl, bookmarkTitle);
                break;
            case 'move_bookmark':
                this.showMoveDialog(this.contextMenuTarget).catch(error => this.showBookmarkError(error));
                break;
            case 'delete_bookmark':
                if (window.confirm(t('confirm_delete_bookmark', bookmarkTitle))) {
                    this.deleteBookmark(this.contextMenuTarget.dataset.id, bookmarkUrl)
                        .catch(error => this.showBookmarkError(error));
                }
                break;
        }

        this.hideContextMenu();
    }

    async deleteBookmark(id, url) {
        await chrome.bookmarks.remove(id);
        if (this.isBookmarkedPinned(url) && !(await chrome.bookmarks.search({ url })).length) {
            await this.unpinBookmark(url);
        }
    }

    async showMoveDialog(item, rootType) {
        const [tree] = await chrome.bookmarks.getTree();
        const dialog = document.getElementById('moveBookmarkDialog');
        const list = document.getElementById('moveFolders');
        list.replaceChildren();
        const appendFolder = (folder, path) => {
            if (folder.unmodifiable) return;
            const button = document.createElement('button');
            button.type = 'submit';
            button.value = folder.id;
            button.textContent = path;
            button.disabled = folder.id === item.dataset.parentId;
            list.appendChild(button);
            for (const child of folder.children || []) {
                if (!child.url) appendFolder(child, path + ' › ' + (child.title || t('unnamed_folder')));
            }
        };

        for (const root of tree.children) {
            const type = bookmarkRootType(root);
            if (type !== 'bookmarks-bar' && type !== 'other') continue;
            if (rootType && type !== rootType) continue;
            let name = root.title || t(type === 'other' ? 'other_bookmarks' : 'bookmarks_bar');
            if (tree.children.some(other => other !== root && bookmarkRootType(other) === type)) {
                name += ' · ' + t(root.syncing ? 'account_folders' : 'device_folders');
            }
            appendFolder(root, name);
        }
        dialog.dataset.bookmarkId = item.dataset.id;
        document.getElementById('moveBookmarkTitle').textContent = item.title;
        dialog.showModal();
    }

    // ========== 二维码分享功能 ==========

    /**
     * 显示二维码分享弹窗
     */
    showQRCodeModal(url, title) {
        document.getElementById('qrcodeTitle').textContent = title;
        this.generateQRCode(url, document.getElementById('qrcodeCanvas'));
        document.getElementById('copyLinkBtn').onclick = () => this.copyToClipboard(url);
        document.getElementById('qrcodeModal').classList.add('show');
    }

    /**
     * 生成二维码
     */
    generateQRCode(text, container) {
        try {
            const qr = qrcode(0, 'H');
            qr.addData(text);
            qr.make();
            const image = document.createElement('img');
            image.alt = t('qrcode_share');
            const cellSize = Math.max(1, Math.floor(232 / (qr.getModuleCount() + 8)));
            image.src = qr.createDataURL(cellSize);
            container.replaceChildren(image);
        } catch (error) {
            console.error('生成二维码失败:', error);
            container.textContent = t('qrcode_failed');
        }
    }

    /**
     * 隐藏二维码弹窗
     */
    hideQRCodeModal() {
        document.getElementById('qrcodeModal').classList.remove('show');
    }

    /**
     * 复制到剪贴板
     */
    copyToClipboard(text) {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                // 使用现代剪贴板API
                navigator.clipboard.writeText(text).catch(() => {
                    this.fallbackCopyToClipboard(text);
                });
            } else {
                // 降级方案
                this.fallbackCopyToClipboard(text);
            }
        } catch (error) {
            console.error('复制失败:', error);
            this.fallbackCopyToClipboard(text);
        }
    }

    /**
     * 降级复制方案
     */
    fallbackCopyToClipboard(text) {
        try {
            const textArea = document.createElement('textarea');
            textArea.value = text;
            textArea.style.position = 'fixed';
            textArea.style.left = '-999999px';
            textArea.style.top = '-999999px';
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();

            document.execCommand('copy');
            document.body.removeChild(textArea);
        } catch (error) {
            console.error('降级复制失败:', error);
        }
    }

    // ========== 主题与显示设置 ==========

    initTheme() {
        this.applyTheme(this.settings.theme || 'system');

        if (this.themeMediaQuery) {
            const handler = () => {
                if (this.settings.theme === 'system') {
                    this.applyTheme('system');
                }
            };

            if (this.themeMediaQuery.addEventListener) {
                this.themeMediaQuery.addEventListener('change', handler);
            } else if (this.themeMediaQuery.addListener) {
                this.themeMediaQuery.addListener(handler);
            }
        }
    }

    getResolvedTheme(preference) {
        if (preference === 'system') {
            return this.themeMediaQuery && this.themeMediaQuery.matches ? 'dark' : 'light';
        }
        return preference;
    }

    applyTheme(preference = 'system') {
        this.settings.theme = preference;
        const resolvedTheme = this.getResolvedTheme(preference);
        document.documentElement.setAttribute('data-theme', resolvedTheme);
        this.highlightActiveThemeOption(preference);
    }

    highlightActiveThemeOption(preference) {
        const themeRadios = document.querySelectorAll('input[name="themePreference"]');
        themeRadios.forEach(radio => {
            radio.checked = radio.value === preference;
        });
    }

}

// 初始化应用
document.addEventListener('DOMContentLoaded', () => {
    new MarkLauncher();
});
