// Runs in the page (MAIN world). Bilt keeps its access token in memory only,
// so grab it off the page's own /backend/ calls and leave it on <html> for the
// isolated content script (bilt.js) to read.
(() => {
    const keep = (url, auth) => {
        if (typeof auth === "string" && auth.startsWith("Bearer ") && String(url).includes("/backend/")) {
            document.documentElement.dataset.biltToken = auth.slice(7);
        }
    };
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
        try {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            keep(input instanceof Request ? input.url : input, headers.get("authorization"));
        } catch {}
        return origFetch.apply(this, arguments);
    };
    const origOpen = XMLHttpRequest.prototype.open;
    const origSet = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (method, url) {
        this._biltUrl = url;
        return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (name.toLowerCase() === "authorization") keep(this._biltUrl, value);
        return origSet.apply(this, arguments);
    };
})();
