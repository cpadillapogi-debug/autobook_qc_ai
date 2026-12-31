(function () {
  const s = document.currentScript;
  const shop = s.getAttribute('data-shop');
  const origin = new URL(s.src).origin;
  if (!shop) return;

  const btn = document.createElement('button');
  btn.textContent = '💬 Ask Receptionist';
  btn.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:99999;padding:12px 16px;border-radius:99px;border:none;background:#2563eb;color:#fff;font-family:system-ui,sans-serif;font-weight:700;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.3)';

  const box = document.createElement('iframe');
  box.src = `${origin}/c/${shop}`;
  box.style.cssText = 'display:none;position:fixed;bottom:74px;right:20px;width:360px;height:520px;max-width:92vw;border:1px solid #334155;border-radius:14px;z-index:99999;background:#0f172a;box-shadow:0 16px 40px rgba(0,0,0,.45)';

  btn.onclick = () => { box.style.display = box.style.display === 'none' ? 'block' : 'none'; };
  document.body.appendChild(btn);
  document.body.appendChild(box);
})();