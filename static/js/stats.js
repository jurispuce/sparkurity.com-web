// Cookieless page-view counter. Sends the page path, the referring site's host name and an optional
// utm_source to /api/hit. Sets no cookies, uses no storage, builds no visitor identifier.
(function () {
  if (!navigator.sendBeacon || /^(localhost|127\.|\[::1\])/.test(location.hostname)) return;
  if (location.pathname.indexOf('/stats') === 0) return;   // do not count views of the dashboard itself
  function send(data) {
    try { navigator.sendBeacon('/api/hit', new Blob([JSON.stringify(data)], { type: 'text/plain' })); } catch (e) {}
  }
  var ref = '';
  try { if (document.referrer) ref = new URL(document.referrer).hostname; } catch (e) {}
  var src = '';
  try { src = new URLSearchParams(location.search).get('utm_source') || ''; } catch (e) {}
  send({ p: location.pathname, r: ref, s: src });

  // <a data-stat-event="tool-download"> counts a click as a named event
  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-stat-event]');
    if (el) send({ e: el.getAttribute('data-stat-event') });
  });
})();
