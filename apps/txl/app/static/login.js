// 登录页逻辑
(function () {
  const form = document.getElementById('login-form');
  const errBox = document.getElementById('login-error');
  const btn = document.getElementById('login-btn');
  const pwdInput = document.getElementById('password');
  const pwdToggle = document.getElementById('pwd-toggle');

  pwdToggle.addEventListener('click', function () {
    const show = pwdInput.type === 'password';
    pwdInput.type = show ? 'text' : 'password';
    pwdToggle.textContent = show ? '隐藏' : '显示';
  });

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    errBox.hidden = true;
    btn.disabled = true;
    btn.textContent = '登录中...';
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('username').value.trim(),
          password: pwdInput.value,
          remember: document.getElementById('remember').checked
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '登录失败');
      window.location.href = '/';
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
      btn.disabled = false;
      btn.textContent = '登 录';
    }
  });
})();
