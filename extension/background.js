chrome.action.onClicked.addListener(() => {
    chrome.tabs.create({ url: 'chrome://bookmarks' }).catch(error => {
        console.error('打开书签管理器失败:', error);
    });
});
