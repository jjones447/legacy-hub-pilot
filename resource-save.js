// Public resource pages continue to work while bookmarking is disabled.
(() => {
  if (!['https://customer-test.legacy-hub-5qo.pages.dev', 'https://staging.legacy-hub-5qo.pages.dev'].includes(location.origin)) return;
  const cards = [...document.querySelectorAll('[data-resource-id]')];
  const endpoint = '/api/portal/saved-resources';
  const panel = document.getElementById('portalSavedResources');
  const dashboard = document.getElementById('dashView');
  const logout = document.getElementById('portalLogoutBtn');
  const placeholder = document.getElementById('portalSavedResourcesPlaceholder');
  let active;

  // Only lifecycle notices cross windows. The server remains the source of session and bookmark data.
  const noticeKey = 'legacy.saved-resources.logout';
  // Host-only, shared by same-origin documents, and longer-lived than the two-hour session.
  // Only the server expires this marker when it clears or issues a session cookie.
  const pendingCookie = '__Host-legacy_saved_logout=pending';
  let pendingNoticeOnly = false;
  function cookieHoldsReads() {
    try {
      return !navigator.cookieEnabled || document.cookie.split(';').some(cookie => cookie.trim() === pendingCookie);
    } catch {
      return true;
    }
  }

  function logoutPending() {
    return pendingNoticeOnly || cookieHoldsReads();
  }

  let channel;
  let storage;
  try {
    if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(noticeKey);
    else {
      storage = window.localStorage;
      // A browser may expose localStorage while disallowing writes to it.
      storage.setItem(noticeKey, 'check');
      storage.removeItem(noticeKey);
    }
  } catch {
    storage = null;
  }

  function handleLogoutNotice(phase) {
    if (phase === 'pending') {
      // Retain the in-memory hold too if the sender could not persist the marker.
      pendingNoticeOnly = !cookieHoldsReads();
      clearControls();
    } else if (phase === 'confirmed') {
      pendingNoticeOnly = false;
      refresh();
    }
  }

  if (channel) {
    channel.onmessage = event => handleLogoutNotice(event.data);
  } else if (storage) {
    window.addEventListener('storage', event => {
      if (event.storageArea === storage && event.key === noticeKey) handleLogoutNotice(event.newValue);
    });
  }

  window.notifySavedResourceLogout = phase => {
    if (phase === 'pending') {
      try {
        document.cookie = pendingCookie + '; Secure; SameSite=Strict; Path=/; Max-Age=86400';
      } catch {
        // Still notify open windows and allow the server logout to proceed.
      }
    }
    handleLogoutNotice(phase);
    try {
      if (channel) channel.postMessage(phase);
      else if (storage) {
        // Repeated logout attempts must each produce a storage event.
        storage.setItem(noticeKey, phase);
        storage.removeItem(noticeKey);
      }
    } catch {
      // A channel or storage failure must never cancel the actual logout.
    }
  };

  if ((!channel && !storage) || (!cards.length && !panel)) return;

  function interrupted(signal) {
    if (signal.aborted) return true;
    if (!logoutPending()) return false;
    clearControls();
    return true;
  }

  function dashboardOwner() {
    if (dashboard?.style.display !== 'block' || logout?.disabled) return '';
    return (window.portalActiveCaregiverKey || '').split('|')[0];
  }

  function clearControls() {
    active?.abort();
    active = null;
    if (panel) {
      panel.hidden = true;
      panel.replaceChildren();
      placeholder.hidden = false;
    }
    for (const card of cards) card.querySelector('[data-save-controls]')?.remove();
  }

  function addControl(card, token, saved, signal) {
    const box = document.createElement('div');
    box.dataset.saveControls = '';
    box.className = 'mt-12';
    if (!token) {
      const link = document.createElement('a');
      link.href = '/portal';
      link.className = 'pos-rel-z2';
      link.textContent = 'Sign in to save';
      box.append(link);
    } else {
      const button = document.createElement('button');
      button.type = 'button';
      // Keep the control above the card's stretched link.
      button.className = 'btn btn-outline btn-sm pos-rel-z2';
      button.textContent = saved ? 'Saved' : 'Save resource';
      button.disabled = saved;
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.className = 'small';
      button.addEventListener('click', async () => {
        if (button.disabled || interrupted(signal)) return;
        button.disabled = true;
        status.textContent = ' Saving…';
        try {
          const response = await fetch(endpoint, {
            method: 'PUT', credentials: 'same-origin', cache: 'no-store', signal,
            headers: { 'Content-Type': 'application/json', 'X-Portal-CSRF': token },
            body: JSON.stringify({ resource_id: card.dataset.resourceId }),
          });
          if (interrupted(signal)) return;
          if (response.status === 401 || response.status === 403) {
            await refresh();
            return;
          }
          const receipt = await response.json();
          if (!response.ok || !receipt.ok || receipt.status !== 'saved') throw new Error('Save failed');
          if (interrupted(signal)) return;
          button.textContent = 'Saved';
          status.textContent = ' Saved to My Resources.';
        } catch {
          if (interrupted(signal)) return;
          status.textContent = ' Could not confirm the save. Try again.';
          button.disabled = false;
        }
      });
      box.append(button, status);
    }
    card.append(box);
  }

  function showList(items, token, signal) {
    const heading = document.createElement('h5');
    heading.textContent = 'Saved resources';
    const list = document.createElement('ul');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    function showEmpty() {
      if (!list.children.length) status.textContent = 'You have no saved resources.';
    }
    for (const item of items) {
      const row = document.createElement('li');
      const title = item.available && item.href ? document.createElement('a') : document.createElement('span');
      title.textContent = item.title || 'Resource no longer available';
      if (title.tagName === 'A') title.href = item.href;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-outline btn-sm';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + title.textContent);
      remove.addEventListener('click', async () => {
        if (remove.disabled || interrupted(signal)) return;
        remove.disabled = true;
        try {
          const res = await fetch(endpoint, {
            method: 'DELETE', credentials: 'same-origin', cache: 'no-store', signal,
            headers: { 'Content-Type': 'application/json', 'X-Portal-CSRF': token },
            body: JSON.stringify({ resource_id: item.resourceId }),
          });
          if (interrupted(signal)) return;
          if (res.status === 401 || res.status === 403) return refresh();
          const receipt = await res.json();
          if (!res.ok || !receipt.ok || receipt.status !== 'removed') throw new Error('Remove failed');
          if (interrupted(signal)) return;
          const nextButton = (row.nextElementSibling || row.previousElementSibling)?.querySelector('button');
          row.remove();
          status.textContent = 'Resource removed.';
          showEmpty();
          (nextButton || document.querySelector('#portalResourcesCard a[href="resources.html"]'))?.focus();
        } catch {
          if (interrupted(signal)) return;
          remove.disabled = false;
          status.textContent = 'Could not confirm removal. Try again.';
        }
      });
      row.append(title, ' ', remove);
      list.append(row);
    }
    showEmpty();
    panel.replaceChildren(heading, list, status);
    placeholder.hidden = true;
    panel.hidden = false;
  }

  async function refresh() {
    clearControls();
    const owner = dashboardOwner();
    if ((!channel && !storage) || logoutPending() || document.hidden || (!cards.length && !panel) || (panel && !owner)) return;
    active = new AbortController();
    const { signal } = active;
    const saved = new Map();
    let token = null;
    let cursor = null;
    try {
      do {
        if (interrupted(signal)) return;
        const url = cursor ? endpoint + '?cursor=' + encodeURIComponent(cursor) : endpoint;
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal });
        if (interrupted(signal)) return;
        if (response.status === 401 && !cursor) break;
        if (!response.ok) return;
        const page = await response.json();
        if (!page.ok || !Array.isArray(page.items) || !page.csrfToken || (token && token !== page.csrfToken)) return;
        if (panel && (page.caregiverId !== owner || dashboardOwner() !== owner)) return;
        token = page.csrfToken;
        for (const item of page.items) saved.set(item.resourceId, item);
        cursor = page.nextCursor;
      } while (cursor);
      if (!interrupted(signal)) {
        if (panel && token && dashboardOwner() === owner) showList(saved.values(), token, signal);
        for (const card of cards) addControl(card, token, saved.has(card.dataset.resourceId), signal);
      }
    } catch {
      // Browsing the public cards does not depend on the private API.
    }
  }

  if (panel && dashboard && logout) {
    const observer = new MutationObserver(refresh);
    observer.observe(dashboard, { attributes: true, attributeFilter: ['style'] });
    observer.observe(logout, { attributes: true, attributeFilter: ['disabled'] });
  }
  window.addEventListener('pagehide', clearControls);
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', refresh);
})();
