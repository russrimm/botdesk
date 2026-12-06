(function () {
  try {
    // Written by the app as JSON (writeStorage), e.g. "dark".
    var raw = localStorage.getItem('botdesk.theme');
    var t = raw ? JSON.parse(raw) : null;
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (_e) {
    /* storage can be blocked or hold something unexpected; the system theme is used */
  }
})();
