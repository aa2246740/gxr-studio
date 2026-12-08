// 首屏同步初始化主题，避免浅灰偏好刷新时闪现暗房底色；独立同源文件以兼容 strict CSP（default-src 'self'）。
(function () {
  var mode = 'dark';
  try {
    if (window.localStorage && window.localStorage.getItem('gxr.mobile.theme') === 'light') {
      mode = 'light';
    }
  } catch (_err) {
    mode = 'dark';
  }
  var root = document.documentElement;
  if (root) {
    root.dataset.theme = mode;
    root.style.colorScheme = mode;
  }
  var themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', mode === 'light' ? '#f3f3f4' : '#030304');
  var statusMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusMeta) statusMeta.setAttribute('content', mode === 'light' ? 'default' : 'black-translucent');
})();
