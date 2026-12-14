const api = globalThis.browser ?? globalThis.chrome;
const tabId = api.devtools.inspectedWindow.tabId;
api.devtools.panels.create("Meowpector", "icons/icon32.png", `panel.html?tab=${tabId}&mode=devtools`);
