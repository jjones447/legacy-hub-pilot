(async function () {
  const root = document.getElementById('profile');
  try {
    const identity = await fetch('/api/portal/me?profile=1', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!identity.ok) throw new Error('fixture session unavailable');
    const { profile_session: proof } = await identity.json();
    if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) throw new Error('fixture session unavailable');
    const editor = createCaregiverProfileEditor(root, {
      epoch: () => 1,
      fetch(url, options) {
        const headers = new Headers(options?.headers);
        headers.set('X-Profile-Session', proof);
        return fetch(url, { ...options, headers });
      },
    });
    await editor.load();
  } catch {
    root.textContent = 'Fixture session unavailable. Reload the page to try again.';
  }
}());
