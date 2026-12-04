// The review page: /review?t=<token from the email or from Settings>
'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const params = new URLSearchParams(location.search);
  const token = params.get('t') || '';
  const source = params.get('from') === 'app' ? 'app' : 'email';
  history.replaceState(null, '', location.pathname); // keep the token out of the address bar
  const LABELS = ['', '😞 Bad', '😕 Not great', '🙂 Okay', '😀 Good', '🤩 Love it!'];
  let rating = 0;

  const show = (id, on = true) => $(id).classList.toggle('hidden', !on);
  function broken(text) {
    $('#review-who').textContent = '';
    $('#review-broken-text').textContent = text;
    show('#review-form', false);
    show('#review-broken');
  }
  function setRating(n) {
    rating = n;
    document.querySelectorAll('#stars button').forEach((b) => {
      const on = Number(b.dataset.star) <= n;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(Number(b.dataset.star) === n));
    });
    $('#star-label').textContent = LABELS[n] || 'Tap the stars';
    $('#review-submit').disabled = !n;
  }
  const count = () => ($('#review-count').textContent = `${$('#review-text').value.length} / 1000`);

  document.querySelectorAll('#stars button').forEach((b) => b.addEventListener('click', () => setRating(Number(b.dataset.star))));
  $('#review-text').addEventListener('input', count);

  async function call(method, body) {
    const res = await fetch(method === 'GET' ? `/api/reviews?t=${encodeURIComponent(token)}` : '/api/reviews', {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  if (!token) return broken('This page needs the link from your email. In the app, open Settings → Rate the app.');
  call('GET')
    .then(({ username, review }) => {
      $('#review-who').textContent = review ? `Hi ${username}! You can change your review here.` : `Hi ${username}! How do you like it so far?`;
      if (review) {
        setRating(review.rating);
        $('#review-text').value = review.text || '';
        $('#review-submit').textContent = 'Update review';
        count();
      }
      show('#review-form');
    })
    .catch((err) => broken(err.message));

  $('#review-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!rating) return;
    const btn = $('#review-submit');
    btn.disabled = true;
    show('#review-error', false);
    try {
      await call('POST', { t: token, rating, text: $('#review-text').value, source });
      show('#review-form', false);
      $('#review-who').textContent = '';
      show('#review-done');
    } catch (err) {
      $('#review-error').textContent = err.message;
      show('#review-error');
      btn.disabled = false;
    }
  });
})();
